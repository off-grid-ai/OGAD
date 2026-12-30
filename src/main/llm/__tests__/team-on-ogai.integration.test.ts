/**
 * Team mode through OGAI-E: the app says how many chats the person allows, OGAI-E counts what the memory holds, and
 * the gateway's line follows what was really loaded. Only the llama-server program is fake.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  installFakeLlamaEngine,
  unusedPort,
  writeGguf,
  type FakeLlamaEngine
} from '../../__tests__/harness/fake-llama-engine'

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-team-ogai-'))
vi.mock('electron', () => ({
  app: { getPath: () => PROFILE, isPackaged: false, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

let engine: FakeLlamaEngine
let service: import('../../llm').LLMService

beforeAll(async () => {
  vi.stubEnv('OFFGRID_DATA_DIR', PROFILE)
  vi.stubEnv('OFFGRID_BIN_DIR', path.join(PROFILE, 'bin'))
  vi.stubEnv('OFFGRID_RESOURCE_DIR', undefined)
  engine = installFakeLlamaEngine(path.join(PROFILE, 'bin'), ['llama', 'llama-cpu'])
  const manager = await import('../../models-manager')
  const model = await manager.importLocalModel(writeGguf(path.join(PROFILE, 'files'), 'team.gguf'))
  expect(await manager.setActiveModel(model.id!)).toEqual({ success: true })
  const { LLMService } = await import('../../llm')
  service = new LLMService()
  ;(service as unknown as { port: number }).port = await unusedPort()
})

afterAll(async () => {
  service.stop()
  ;(await import('../../llm')).llm.stop()
  await (await import('../../ogai')).stopOgai()
  vi.unstubAllEnvs()
  fs.rmSync(PROFILE, { recursive: true, force: true })
})

async function loaded(): Promise<string[]> {
  await service.init()
  await vi.waitFor(() => expect(service.isReady()).toBe(true), { timeout: 10_000 })
  return engine.launches().at(-1)!.args
}
const valueOf = (args: string[], flag: string): number => Number(args[args.indexOf(flag) + 1])

it('serves the chats the person allows, over one shared context, and says so', async () => {
  await service.setSettings({ gatewayMode: 'team', gatewayClients: 2 })
  const args = await loaded()
  expect(valueOf(args, '--parallel')).toBe(2)
  expect(args).toContain('--kv-unified')
  expect(service.gatewaySlots()).toBe(2)
  expect(service.gatewaySlotsMax()).toBeGreaterThanOrEqual(2)
  expect(service.gatewayPoolTokens()).toBeGreaterThanOrEqual(service.getSettings().ctxSize!)
})

it('Auto serves as many as OGAI-E found room for', async () => {
  await service.setSettings({ gatewayClients: null })
  const args = await loaded()
  expect(service.gatewaySlots()).toBe(valueOf(args, '--parallel'))
  expect(service.gatewaySlots()).toBe(service.gatewaySlotsMax())
  expect(service.gatewaySlots()).toBeGreaterThan(1)
})

it('one person again gets the model to themselves', async () => {
  await service.setSettings({ gatewayMode: 'single' })
  const args = await loaded()
  expect(args).not.toContain('--kv-unified')
  expect([service.gatewaySlots(), service.gatewayPoolTokens()]).toEqual([1, undefined])
})
