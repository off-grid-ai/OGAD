// Main-process adjacent evidence for RELEASE_TEST_CHECKLIST #49. This owns the real
// persisted-settings -> fresh LLMService -> OGAI-E -> loopback native-model socket -> production SSE
// parser chain. The paired renderer test owns the public preload event -> visible chat path.

import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startFakeLlamaServer } from '../../__tests__/harness/fake-llama-server'
import { appChatEngineThrough } from '../../__tests__/harness/fake-llama-engine'
import { stopOgai } from '../../ogai'
import { toResponseGenerationResult } from '../response-result'

vi.mock('electron', () => ({
  app: {
    getPath: () => process.env.OFFGRID_DATA_DIR,
    isPackaged: false,
    getAppPath: () => process.cwd()
  },
  safeStorage: { isEncryptionAvailable: () => false }
}))

const OLD_MAX_TOKENS = 2048
const RAISED_MAX_TOKENS = 4096

describe('persisted response limit over the production local stream', () => {
  it('loads the raised cap in a fresh service and streams beyond the old cap', async () => {
    const originalDataDir = process.env.OFFGRID_DATA_DIR
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-response-limit-'))
    fs.mkdirSync(path.join(dataDir, 'models'), { recursive: true })
    process.env.OFFGRID_DATA_DIR = dataDir
    const originalBinDir = process.env.OFFGRID_BIN_DIR
    const fake = await startFakeLlamaServer()
    await appChatEngineThrough(dataDir, `http://127.0.0.1:${fake.port}`)

    try {
      const { LLMService } = await import('../../llm')
      const settingsOwner = new LLMService()
      await settingsOwner.setSettings({ maxTokens: RAISED_MAX_TOKENS })

      const settingsPath = path.join(dataDir, 'models', 'llm-settings.json')
      expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).maxTokens).toBe(RAISED_MAX_TOKENS)

      // Reload from disk so this request cannot pass by retaining the setter's in-memory state.
      const reloaded = new LLMService()
      expect(reloaded.getSettings().maxTokens).toBe(RAISED_MAX_TOKENS)
      await reloaded.init()

      const nativeTokenDeltas = Array.from({ length: OLD_MAX_TOKENS + 2 }, (_, index) =>
        index === OLD_MAX_TOKENS + 1 ? ' LIMIT-END' : 'x'
      )
      fake.enqueue({ contentDeltas: nativeTokenDeltas, finishReason: 'length' })
      const streamed: string[] = []
      const result = await reloaded.chatStream('Write a long answer', [], (text, kind) => {
        if (kind === 'content') streamed.push(text)
      })

      expect(fake.requests).toHaveLength(1)
      expect(fake.requests[0]!.max_tokens).toBe(RAISED_MAX_TOKENS)
      expect(streamed).toHaveLength(OLD_MAX_TOKENS + 2)
      expect(streamed.join('')).toBe(result.content)
      expect(result.content).toMatch(/LIMIT-END$/)
      expect(result.finishReason).toBe('length')
      expect(result.maxTokens).toBe(RAISED_MAX_TOKENS)
      // toMatchObject, not toEqual: the result also carries measured generation metrics whose
      // values are wall-clock and therefore not assertable here. The metrics themselves are tested
      // in generation-metrics, against fixed inputs.
      expect(toResponseGenerationResult(result)).toMatchObject({
        answer: result.content,
        cutoff: { reason: 'max_tokens', maxTokens: RAISED_MAX_TOKENS }
      })
    } finally {
      await stopOgai()
      await fake.close()
      fs.rmSync(dataDir, { recursive: true, force: true })
      if (originalDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
      else process.env.OFFGRID_DATA_DIR = originalDataDir
      if (originalBinDir === undefined) delete process.env.OFFGRID_BIN_DIR
      else process.env.OFFGRID_BIN_DIR = originalBinDir
    }
  })
})
