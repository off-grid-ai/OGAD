#!/usr/bin/env node
// Updates real, packaged apps on a throwaway profile, on Linux, macOS or Windows (Node 22 or later):
//
//   node scripts/update-test.mjs --new <app> [--old <app>]... --work <empty folder> [--models <folder>] [--offline-only]
//
// An <app> is a published file (.AppImage, -mac.zip, .nsis.7z) or an unpacked app. For each --old it makes a chat,
// settings and a model in that version, opens the same profile in --new, and checks that all of it is still there and
// that the next message is answered. Then it starts --new with no internet, with engine updates off, and with an engine
// download that breaks halfway. --models holds the chat model's file, so it is not downloaded again.
// --offline-only does just the start with no internet: the release runs it on every app it packages.
//
// Off Grid AI Desktop must be closed: an open copy would answer in the test's place, so the script stops.
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { parseArgs } from 'node:util'

const MODEL = { id: 'LiquidAI/LFM3-1.7B-GGUF', file: 'LFM3-1.7B-Q4_K_M.gguf' }
const STORE = 'runtime.getoffgridai.co'
const MODEL_HOSTS = /(^|\.)(huggingface\.co|hf\.co)$/
const DEBUG_PORT = 9347
const GATEWAY_PORTS = Array.from({ length: 12 }, (_, i) => 7878 + i)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const { values: args } = parseArgs({
  options: {
    new: { type: 'string' },
    old: { type: 'string', multiple: true, default: [] },
    work: { type: 'string' },
    models: { type: 'string' },
    'offline-only': { type: 'boolean', default: false }
  }
})
if (!args.new || !args.work) {
  console.error(
    'usage: update-test.mjs --new <app> [--old <app>]... --work <empty folder> [--models <folder>] [--offline-only]'
  )
  process.exit(2)
}
const work = path.resolve(args.work)
fs.mkdirSync(work, { recursive: true })
if (fs.readdirSync(work).length) {
  console.error(`${work} is not empty. The test needs a folder of its own.`)
  process.exit(2)
}

const results = []
function report(outcome, what, detail = '') {
  results.push({ outcome, what, detail })
  console.log(`${outcome.padEnd(7)} ${what}${detail ? `: ${detail}` : ''}`)
}
const check = (ok, what, detail) => report(ok ? 'PASS' : 'FAIL', what, detail)

// ---- The internet, as the app sees it. Every request goes through here, so it can be cut and is written down.
const traffic = { mode: 'open', hosts: new Map() }
const seen = (host) => traffic.hosts.get(host) ?? 0
const proxy = http.createServer((_request, response) => response.writeHead(502).end())
proxy.on('connect', (request, client, head) => {
  const [host, port] = request.url.split(':')
  traffic.hosts.set(host, seen(host))
  client.on('error', () => {})
  if (traffic.mode === 'offline') return client.end('HTTP/1.1 502 Offline\r\n\r\n')
  const server = net.connect(Number(port) || 443, host, () => {
    client.write('HTTP/1.1 200 OK\r\n\r\n')
    server.write(head)
    client.pipe(server)
  })
  server.on('data', (chunk) => {
    traffic.hosts.set(host, seen(host) + chunk.length)
    // The store's list is a few hundred KB; past 2 MB this is an engine file, and the line drops.
    if (traffic.mode === 'broken-engine' && host === STORE && seen(host) > 2 * 1024 ** 2) {
      server.destroy()
      client.destroy()
    } else client.write(chunk)
  })
  server.on('end', () => client.end())
  server.on('error', () => client.destroy())
  client.on('close', () => server.destroy())
})
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`

// ---- The apps.
function programIn(folder) {
  const names = fs.readdirSync(folder)
  const app = names.find((name) => name.endsWith('.app'))
  if (app) {
    const programs = path.join(folder, app, 'Contents', 'MacOS')
    return path.join(programs, fs.readdirSync(programs)[0])
  }
  const program =
    names.find((name) => name === 'AppRun' || name === 'off-grid-ai') ??
    names.find((name) => name.endsWith('.exe') && !/^(uninstall|elevate)/i.test(name))
  if (!program) throw new Error(`No app in ${folder}`)
  return path.join(folder, program)
}

function openApp(given, name) {
  const source = path.resolve(given)
  if (source.endsWith('.app')) return programIn(path.dirname(source))
  if (fs.statSync(source).isDirectory()) return programIn(source)
  const folder = path.join(work, 'apps', name)
  fs.mkdirSync(folder, { recursive: true })
  if (source.endsWith('.AppImage')) {
    const image = path.join(folder, 'app.AppImage')
    fs.copyFileSync(source, image)
    fs.chmodSync(image, 0o755)
    execFileSync(image, ['--appimage-extract'], { cwd: folder, stdio: 'ignore' })
    return programIn(path.join(folder, 'squashfs-root'))
  }
  if (process.platform === 'darwin') execFileSync('ditto', ['-xk', source, folder])
  // Windows' own tar opens .7z files.
  else execFileSync('tar', ['-xf', source, '-C', folder])
  return programIn(folder)
}

const answers = (port) =>
  fetch(`http://127.0.0.1:${port}/v1/gateway/status`, { signal: AbortSignal.timeout(1500) }).then(
    (response) => response.ok,
    () => false
  )
const firstAnswering = async (ports) => {
  const up = await Promise.all(ports.map(answers))
  return ports[up.indexOf(true)]
}

let running = null
async function start(program, profile) {
  const environment = {
    ...process.env,
    OFFGRID_USER_DATA: profile,
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: '127.0.0.1,localhost,::1'
  }
  delete environment.ELECTRON_RUN_AS_NODE
  const flags = [`--remote-debugging-port=${DEBUG_PORT}`, `--proxy-server=${proxyUrl}`]
  if (process.platform === 'linux') flags.push('--no-sandbox', '--password-store=basic')
  const log = fs.openSync(path.join(work, 'app.log'), 'a')
  const child = spawn(program, flags, {
    env: environment,
    stdio: ['ignore', log, log],
    detached: process.platform !== 'win32'
  })
  fs.closeSync(log)
  running = child
  const deadline = Date.now() + 180_000
  let port
  while (Date.now() < deadline && child.exitCode === null) {
    port = await firstAnswering(GATEWAY_PORTS)
    if (port && (await ask('typeof window.api').catch(() => null)) === 'object') return { port }
    await wait(1000)
  }
  throw new Error(
    `The app did not open (${child.exitCode ?? 'still starting after 3 minutes'}). See app.log.`
  )
}

async function stop() {
  const child = running
  running = null
  if (!child || child.exitCode !== null) return
  const gone = new Promise((resolve) => child.once('exit', resolve))
  if (process.platform === 'win32')
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else {
    // Quit as a person would, then make sure its engines are gone too.
    child.kill('SIGTERM')
    await Promise.race([gone, wait(20_000)])
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // Everything had closed already.
    }
  }
  await gone
  for (let i = 0; i < 20 && (await firstAnswering(GATEWAY_PORTS)); i++) await wait(500)
}

/** Runs an expression in the app's own window. */
async function ask(expression, timeoutMs = 300_000) {
  const pages = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()
  const page = pages.find((target) => target.type === 'page' && !target.url.startsWith('devtools'))
  if (!page) throw new Error('the app has no window')
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  try {
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = () => reject(new Error('the window did not answer'))
    })
    const reply = await new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000} s`)), timeoutMs).unref()
      socket.onclose = () => reject(new Error('the window closed'))
      socket.onmessage = ({ data }) => resolve(JSON.parse(data))
      const params = {
        expression: `(async () => (${expression}))()`,
        awaitPromise: true,
        returnByValue: true
      }
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params }))
    })
    const failed = reply.result?.exceptionDetails
    if (failed) throw new Error(failed.exception?.description ?? failed.text)
    return reply.result?.result?.value
  } finally {
    socket.onclose = null
    socket.close()
  }
}
const call = (name, ...values) =>
  ask(`await window.api.${name}(${values.map((v) => JSON.stringify(v) ?? 'undefined').join(', ')})`)

// ---- What a person does.
async function chooseModel({ port }, profile) {
  const post = async (route, body) =>
    (
      await fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    ).json()
  if (!fs.existsSync(path.join(profile, 'models', MODEL.file))) {
    await post('/v1/models/pull', { id: MODEL.id })
    const status = `http://127.0.0.1:${port}/v1/models/pull/status?id=${encodeURIComponent(MODEL.id)}`
    for (let state = ''; state !== 'completed'; await wait(3000)) {
      state = (await (await fetch(status)).json()).status
      if (state === 'failed') throw new Error('the model did not download')
    }
  }
  await post('/v1/models/activate', { id: MODEL.id, kind: 'text' })
}

/** One turn as the chat screen makes it: ask with the chat so far, then keep both messages. */
async function say(chat, question) {
  const before = (await call('getRagMessages', chat)).map(({ role, content }) => ({
    role,
    content
  }))
  // The last argument but none: no memory search, so the answer comes from the model alone.
  const { answer } = await call('ragChat', question, undefined, before, null, chat, true)
  await call('addRagMessage', chat, 'user', question)
  await call('addRagMessage', chat, 'assistant', answer)
  return answer
}

async function checkAnswer(chat, question, expected, what) {
  try {
    const answer = await say(chat, question)
    check(expected.test(answer), what, JSON.stringify(answer.slice(0, 160)))
  } catch (error) {
    check(false, what, error.message)
  }
}

const modelFiles = (profile) =>
  fs
    .readdirSync(path.join(profile, 'models'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.gguf'))
    .map(({ name }) => {
      const { size, mtimeMs } = fs.statSync(path.join(profile, 'models', name))
      return `${name} ${size} ${mtimeMs}`
    })
    .sort()

async function whatIsThere(chat, profile) {
  return {
    version: await call('getAppVersion'),
    messages: (await call('getRagMessages', chat)).map(({ role, content }) => ({ role, content })),
    listed: JSON.stringify(await call('getRagConversations')).includes(chat),
    settings: await call('getSettings'),
    updates: await call('updateGetPrefs'),
    engineUpdates: (await call('engineUpdates.status')).enabled,
    models: modelFiles(profile)
  }
}

function newProfile(name) {
  const profile = path.join(work, 'profiles', name)
  fs.mkdirSync(path.join(profile, 'models'), { recursive: true })
  const model = args.models && path.join(args.models, MODEL.file)
  if (model && fs.existsSync(model))
    fs.cpSync(model, path.join(profile, 'models', MODEL.file), { preserveTimestamps: true })
  return profile
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

async function updateFrom(old, name, fresh) {
  console.log(`\n== Update from ${name}`)
  traffic.mode = 'open'
  const profile = newProfile(name)
  const chat = randomUUID()
  const app = await start(old, profile)
  // The old app must not fetch a published update of its own in the middle of the test.
  await call('updateSetAuto', false)
  await call('engineUpdates.setEnabled', false)
  await call('saveSetting', 'updateTestSetting', { kept: name })
  await chooseModel(app, profile)
  await call('createRagConversation', chat, 'Update test')
  const word = 'marigold'
  await say(chat, `My dog is called ${word}. Name one treat dogs like.`)
  const before = await whatIsThere(chat, profile)
  await stop()

  traffic.hosts.clear()
  await start(fresh, profile)
  const after = await whatIsThere(chat, profile)
  check(
    after.version !== before.version,
    'the new version opened',
    `${before.version} -> ${after.version}`
  )
  check(
    after.listed && same(after.messages, before.messages),
    'the old chat opens with every message'
  )
  // The app's note of the hardware it set itself up for is redone by a new version; the choice in it stays.
  const choice = (settings, key) =>
    key === 'runtime:best-settings' ? settings[key]?.mode : settings[key]
  const changed = Object.keys(before.settings).filter(
    (key) => !same(choice(before.settings, key), choice(after.settings, key))
  )
  check(!changed.length, 'every setting is kept', changed.join(', '))
  check(
    after.updates.auto === false && after.updates.channel === before.updates.channel,
    'the app update choice is kept'
  )
  check(after.engineUpdates === false, 'the engine update choice is kept')
  await checkAnswer(
    chat,
    'What is my dog called?',
    new RegExp(word, 'i'),
    'the next message in the old chat is answered'
  )
  check(same(modelFiles(profile), before.models), 'the model files are untouched')
  const fetched = [...traffic.hosts].filter(
    ([host, bytes]) => MODEL_HOSTS.test(host) && bytes > 1024 ** 2
  )
  check(
    !fetched.length,
    'no model is downloaded again',
    fetched.map(([host, bytes]) => `${host} ${bytes}`).join(', ')
  )
  await stop()
  return profile
}

async function freshStart(fresh, name, mode, then) {
  console.log(`\n== ${name}`)
  const profile = newProfile(name.replaceAll(' ', '-'))
  if (!fs.existsSync(path.join(profile, 'models', MODEL.file))) {
    const downloaded = args.old
      .map((_old, i) => path.join(work, 'profiles', `old-${i + 1}`, 'models', MODEL.file))
      .find((file) => fs.existsSync(file))
    if (!downloaded) return report('NOT RUN', name, 'needs --models with the chat model')
    fs.copyFileSync(downloaded, path.join(profile, 'models', MODEL.file))
  }
  traffic.mode = mode
  traffic.hosts.clear()
  const app = await start(fresh, profile)
  await then(app, profile)
  await stop()
}

async function chatIn(app, profile, what) {
  const chat = randomUUID()
  await chooseModel(app, profile)
  await call('createRagConversation', chat, 'Update test')
  await checkAnswer(chat, 'What is the capital of France? One word.', /paris/i, what)
}

/** One part of the test; a part that breaks is a failure, and the next still runs. */
async function part(name, run) {
  try {
    await run()
  } catch (error) {
    check(false, name, error.message)
  }
  await stop()
}

const taken = await firstAnswering(GATEWAY_PORTS)
if (taken) {
  console.error(`An app already answers on port ${taken}. Close Off Grid AI Desktop first.`)
  process.exit(2)
}
process.on('SIGINT', () => void stop().finally(() => process.exit(130)))

const fresh = openApp(args.new, 'new')
for (const [i, old] of args.old.entries()) {
  const name = `old-${i + 1}`
  await part(`update from ${old}`, () => updateFrom(openApp(old, name), name, fresh))
}
await part('no internet', () =>
  freshStart(fresh, 'no internet', 'offline', (app, profile) =>
    chatIn(app, profile, 'a first start with no internet answers')
  )
)
if (!args['offline-only']) {
  await part('updates off', () =>
    freshStart(fresh, 'updates off', 'open', async (app, profile) => {
      await call('engineUpdates.setEnabled', false)
      await stop()
      traffic.hosts.clear()
      const again = await start(fresh, profile)
      await chatIn(again, profile, 'with engine updates off, chat answers')
      await wait(75_000) // the app's own check comes a minute after it opens
      check(
        !traffic.hosts.has(STORE),
        'with engine updates off, the engine store is never contacted'
      )
    })
  )
  await part('broken engine download', () =>
    freshStart(fresh, 'broken engine download', 'broken-engine', async (app, profile) => {
      const status = await call('engineUpdates.check')
      if (seen(STORE) > 2 * 1024 ** 2)
        check(
          status.phase === 'failed',
          'the app says the engine download failed',
          status.error ?? status.phase
        )
      else
        report(
          'NOT RUN',
          'a broken engine download',
          `the store had nothing new for this app (${status.phase})`
        )
      await chatIn(app, profile, 'chat answers whatever the engine store did')
    })
  )
}
proxy.close()

const count = (outcome) => results.filter((result) => result.outcome === outcome).length
fs.writeFileSync(path.join(work, 'results.json'), JSON.stringify(results, null, 2))
console.log(
  `\n${count('PASS')} passed, ${count('FAIL')} failed, ${count('NOT RUN')} not run. Log: ${path.join(work, 'app.log')}`
)
process.exit(count('FAIL') || !count('PASS') ? 1 : 0)
