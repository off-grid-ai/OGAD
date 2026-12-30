/**
 * RELEASE_TEST_CHECKLIST #146 - a held model port never dead-ends the app.
 *
 * The first owner is either the already-running healthy production llama-server or a separate
 * process launching the only fake: a behaviour-faithful native llama-server boundary on the real
 * production port. The contender is the production LLMService, which - rather than refusing when
 * the preferred port is taken - scans upward for a free port and starts its own engine there, so
 * the app works even when something else holds :8439. Real lsof/ps parent ownership, loopback
 * HTTP, GGUF validation, model resolution, free-port fallback, and chat-health presentation
 * remain real. Cleanup only owns processes this test spawned. The "production port" here is a free
 * port this test takes at setup and hands the service as its preferred port (OFFGRID_LLAMA_PORT), so
 * an app running on this machine, with its engine on 8439, is never probed, adopted or reaped.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseWindowsListenerPids, sysTool } from '../kill-orphan-port'
import net from 'node:net'

const fixture = (() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-port-owner-'))
  return {
    root,
    dataDir: path.join(root, 'data'),
    binDir: path.join(root, 'bin'),
    engineLog: path.join(root, 'engine.log')
  }
})()
const previousDataDir = process.env.OFFGRID_DATA_DIR
const previousBinDir = process.env.OFFGRID_BIN_DIR
process.env.OFFGRID_DATA_DIR = fixture.dataDir
process.env.OFFGRID_BIN_DIR = fixture.binDir

vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dataDir,
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getVersion: () => 'test'
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

/** The preferred model port for this run: free when taken, never the installed app's 8439. */
let preferred = 0
const previousLlamaPort = process.env.OFFGRID_LLAMA_PORT

function takeFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

let liveOwner: ChildProcess | null = null
let enginePid = 0
const EXPECTED_MODEL_ID = 'first-owner'

function createValidGguf(filePath: string): void {
  const bytes = Buffer.alloc(2_048)
  bytes.write('GGUF')
  fs.writeFileSync(filePath, bytes)
}

function installNativeBoundary(): string {
  const executable = path.join(fixture.binDir, 'llama', 'llama-server')
  fs.mkdirSync(path.dirname(executable), { recursive: true })
  fs.writeFileSync(
    executable,
    `#!/usr/bin/env node
const fs = require('node:fs')
const http = require('node:http')
const args = process.argv.slice(2)
if (args.includes('--list-devices')) {
  console.log('Available devices:\\n  (none)')
  process.exit(0)
}
const port = Number(args[args.indexOf('--port') + 1])
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json')
  if (req.url === '/health') return res.end('{"status":"ok"}')
  if (req.url === '/v1/models') return res.end('{"data":[{"id":"first-owner"}]}')
  res.statusCode = 404
  res.end('{}')
})
server.listen(port, '127.0.0.1', () => {
    const address = server.address()
    const actualPort = typeof address === 'object' && address ? address.port : port
    // Only the test-spawned FIRST owner sets this log; the production LLMService spawning the
    // same binary on its fallback port does NOT, so it must not crash on a missing log path.
    if (process.env.OFFGRID_TEST_ENGINE_LOG) {
      fs.appendFileSync(
        process.env.OFFGRID_TEST_ENGINE_LOG,
        String(process.pid) + ':' + String(actualPort) + '\\n'
      )
    }
})
process.on('SIGTERM', () => server.close(() => process.exit(0)))
`
  )
  fs.chmodSync(executable, 0o755)
  // This fixture is a CPU-only server. Linux and Windows now probe the GPU
  // variants before launch, so give the contender the CPU fallback path.
  const cpuExecutable = path.join(fixture.binDir, 'llama-cpu', 'llama-server')
  fs.mkdirSync(path.dirname(cpuExecutable), { recursive: true })
  fs.copyFileSync(executable, cpuExecutable)
  fs.chmodSync(cpuExecutable, 0o755)
  return executable
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  label: string,
  timeout = 5_000
): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function engineIsReady(): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(preferred)}/v1/models`)
    const body = (await response.json()) as { data?: { id?: string }[] }
    const modelId = body.data?.[0]?.id
    return response.ok && modelId === EXPECTED_MODEL_ID
  } catch {
    return false
  }
}

function listenerPids(): number[] {
  try {
    if (process.platform === 'win32') {
      return parseWindowsListenerPids(
        execSync(`"${sysTool('netstat')}" -ano -p tcp`, { encoding: 'utf-8' }),
        preferred
      ).map(Number)
    }
    return execSync(`"${sysTool('lsof')}" -tiTCP:${String(preferred)} -sTCP:LISTEN`, {
      encoding: 'utf-8'
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(Number)
  } catch {
    return []
  }
}

beforeAll(async () => {
  preferred = await takeFreePort()
  process.env.OFFGRID_LLAMA_PORT = String(preferred)
  const modelsDir = path.join(fixture.dataDir, 'models')
  fs.mkdirSync(modelsDir, { recursive: true })
  const modelName = 'port-owner-fixture.gguf'
  createValidGguf(path.join(modelsDir, modelName))
  fs.writeFileSync(
    path.join(modelsDir, 'active-model.json'),
    JSON.stringify({ id: 'port-owner-fixture', primary: modelName })
  )
  const executable = installNativeBoundary()

  // Nothing else may hold the port this test owns; a stray listener would be a bug in the setup.
  expect(listenerPids()).toEqual([])

  const ownerSource = `
const { spawn } = require('node:child_process')
let child
let stopping = false
function startOwner() {
  child = spawn(process.env.OFFGRID_TEST_ENGINE, ['--port', process.env.OFFGRID_TEST_PORT], {
    env: process.env,
    stdio: 'ignore'
  })
  child.on('exit', () => {
    if (stopping) process.exit(0)
    setTimeout(startOwner, 100)
  })
}
process.on('SIGTERM', () => {
  stopping = true
  if (child) child.kill('SIGTERM')
  else process.exit(0)
})
startOwner()
setInterval(() => {}, 1000)
`
  liveOwner = spawn(process.execPath, ['-e', ownerSource], {
    env: {
      ...process.env,
      OFFGRID_TEST_ENGINE: executable,
      OFFGRID_TEST_ENGINE_LOG: fixture.engineLog,
      OFFGRID_TEST_PORT: String(preferred)
    },
    stdio: 'ignore'
  })
  await waitFor(
    () =>
      fs.existsSync(fixture.engineLog) && fs.readFileSync(fixture.engineLog, 'utf8').trim() !== '',
    'first model engine address',
    20_000
  )
  const [pidText, portText] = fs.readFileSync(fixture.engineLog, 'utf8').trim().split(':')
  enginePid = Number(pidText)
  expect(Number(portText)).toBe(preferred)
  await waitFor(engineIsReady, 'first model engine owner', 20_000)
}, 25_000)

afterAll(async () => {
  if (gateway) (await import('../model-server')).stopModelServer()
  if (liveOwner) {
    liveOwner.kill('SIGTERM')
    await waitFor(() => !processIsAlive(enginePid), 'first model engine to exit')
  }
  if (previousLlamaPort === undefined) delete process.env.OFFGRID_LLAMA_PORT
  else process.env.OFFGRID_LLAMA_PORT = previousLlamaPort
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
  if (previousBinDir === undefined) delete process.env.OFFGRID_BIN_DIR
  else process.env.OFFGRID_BIN_DIR = previousBinDir
  fs.rmSync(fixture.root, { recursive: true, force: true })
})

/** The ids the app's own gateway lists, as phones, the extension and other apps read them. */
async function gatewayModelIds(port: number): Promise<string[]> {
  const response = await fetch(`http://127.0.0.1:${String(port)}/v1/models`)
  const body = (await response.json()) as { data?: { id?: string }[] }
  return (body.data ?? []).map((model) => String(model.id))
}

let gateway = 0

describe('model port ownership', () => {
  it("lists none of another app's models while its own engine is not running, though that app answers on the port", async () => {
    const [{ llm }, { startModelServer }] = await Promise.all([
      import('../llm'),
      import('../model-server')
    ])
    gateway = await takeFreePort()
    await startModelServer(gateway)
    // The other app's engine is up on the port this app prefers, and it answers.
    expect(await engineIsReady()).toBe(true)
    expect(llm.isReady()).toBe(false)
    expect(await gatewayModelIds(gateway)).not.toContain(EXPECTED_MODEL_ID)
  })

  it('preserves the first live engine and falls back to a free port for the second (#146)', async () => {
    const [{ llm }, { getSystemHealth }, { modelPortConflictReason }] = await Promise.all([
      import('../llm'),
      import('../setup'),
      import('../llama-error')
    ])
    const conflict = modelPortConflictReason(preferred)
    const lifecycle: Array<{ ready: boolean; starting: boolean }> = []
    const offHealth = llm.onHealthInvalidated(() =>
      lifecycle.push({ ready: llm.isReady(), starting: llm.isStarting() })
    )

    // The preferred port is held by the first live engine. Rather than dead-ending on a
    // single-owner conflict, the second instance scans upward and starts its own engine on a
    // free port — the app just works even when something else holds :8439.
    await llm.init()
    expect(llm.isReady()).toBe(true)
    expect(llm.getPort()).not.toBe(preferred)
    // The conflict reason is NOT surfaced — we moved instead of refusing.
    expect(llm.lastError()).not.toBe(conflict)
    expect(lifecycle).toContainEqual({ ready: false, starting: true })
    expect(lifecycle).toContainEqual({ ready: true, starting: false })

    // The FIRST engine is untouched: still alive, still the sole owner of the preferred port.
    expect(processIsAlive(enginePid)).toBe(true)
    expect(await engineIsReady()).toBe(true)
    if (liveOwner) {
      expect(fs.readFileSync(fixture.engineLog, 'utf8').trim().split(/\r?\n/)).toEqual([
        `${String(enginePid)}:${String(preferred)}`
      ])
    }

    // Chat health reports UP, on the fallback port — not down with a port-conflict detail.
    const chatHealth = (await getSystemHealth()).components.find(
      (component) => component.id === 'chat'
    )
    expect(chatHealth).toMatchObject({ status: 'ready', port: llm.getPort() })
    expect(chatHealth?.detail).not.toBe(conflict)
    // Its own engine is running now, on its own port: the gateway lists the model that engine holds,
    // and still nothing of the other app's.
    const listed = await gatewayModelIds(gateway)
    expect(listed[0]).toBe(llm.activeModelInfo()?.id)
    expect(listed).not.toContain(EXPECTED_MODEL_ID)

    // Tear down the second engine this test started (the first owner is cleaned up in afterAll).
    await llm.unload()
    expect(lifecycle.at(-1)).toEqual({ ready: false, starting: false })
    offHealth()
  })
})
