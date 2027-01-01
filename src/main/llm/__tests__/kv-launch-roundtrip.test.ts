/**
 * Terminal-artifact regression test for the "explicit KV-cache reverts to f16" bug.
 *
 * The shape test (settings-merge.test.ts) asserts the pure `applyModePreset` return.
 * That is necessary but NOT sufficient (hygiene §D assertion-subject gate): the FEATURE
 * the user cares about is that llama-server actually LAUNCHES with q8_0 after a mode
 * pick AND after an app restart. The terminal artifact is the LOAD SETTINGS — what
 * OGAI-E is really given — reached through the REAL persist→reload path, not a merge
 * function's return value.
 *
 * This drives the whole round-trip against a REAL temp settings file (OFFGRID_DATA_DIR
 * points `modelsDir()` at a mkdtemp dir, so persist() writes and the constructor reads
 * the same JSON on disk — no stubs):
 *   (a) user sets kvCacheType='q8_0' → pins + persists
 *   (b) apply performanceMode='balanced' (the mode preset that carries f16)
 *   (c) RESTART — a fresh LLMService whose constructor re-reads the persisted file
 *   (d) read the load settings of the reloaded instance
 *   (e) assert they say q8_0 with flash attention on — NOT f16
 *
 * Litmus (red-capable by a DIFFERENT mechanism than the merge line): this fails if
 * persist() drops the pin-set, if the constructor doesn't reload kvCacheType/pins, or
 * if the settings builder ignores the KV setting — not only if applyModePreset regresses.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { LLMService, LlmSettings } from '../../llm'

describe('KV-cache launch-args round-trip (persist → restart → launch)', () => {
  let dataDir: string
  const prevDataDir = process.env.OFFGRID_DATA_DIR

  beforeEach(() => {
    // Real temp dir → real settings file on disk (mirrors the vault-service.test.ts /
    // database-integration.dbtest.ts temp-dir pattern).
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-kv-'))
    fs.mkdirSync(path.join(dataDir, 'models'), { recursive: true })
    process.env.OFFGRID_DATA_DIR = dataDir
  })

  afterEach(() => {
    if (prevDataDir === undefined) {
      delete process.env.OFFGRID_DATA_DIR
    } else {
      process.env.OFFGRID_DATA_DIR = prevDataDir
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  // Fresh module instance per test so each LLMService reads the current env/dir.
  async function freshService(): Promise<LLMService> {
    const mod = await import('../../llm')
    return new mod.LLMService()
  }

  // setSettings respawns on a launch-arg change; with no gguf in the temp dir the
  // respawn's init() rejects with "No chat model yet." AFTER persist() has already
  // written — so swallow that expected rejection; the persisted round-trip is intact.
  async function applySettings(svc: LLMService, s: LlmSettings): Promise<void> {
    await svc.setSettings(s).catch(() => {})
  }

  it('q8_0 pinned → balanced mode → RESTART still launches with q8_0 + flash-attn on (not f16)', async () => {
    // (a) user pins q8_0 granularly
    const first = await freshService()
    await applySettings(first, { kvCacheType: 'q8_0' })
    // (b) then picks a performance mode whose preset is f16 (the clobber the bug caused)
    await applySettings(first, { performanceMode: 'balanced' })

    // The persisted file must carry BOTH the value AND the pin-set — the round-trip
    // relies on it, so assert the on-disk contract directly.
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'models', 'llm-settings.json'), 'utf-8')
    )
    expect(persisted.kvCacheType).toBe('q8_0')
    expect(persisted.userExplicit).toContain('kvCacheType')

    // (c) RESTART: a brand-new service whose constructor re-reads the persisted file.
    const restarted = await freshService()

    // (d)+(e) the TERMINAL ARTIFACT: the settings OGAI-E is given after the restart.
    const settings = restarted.loadSettings()
    expect(settings).toMatchObject({ kv_cache: 'q8_0', flash_attention: true })
  })

  it('no pin: conservative → balanced mode → RESTART launches with f16 (no KV flags) — the intended default', async () => {
    // A user who never pinned KV: the mode preset is the source of truth. Go through
    // conservative (q8_0) first so the balanced switch has to actually flip KV back to
    // f16 — an unpinned field follows the mode all the way through the reload.
    const first = await freshService()
    await applySettings(first, { performanceMode: 'conservative' })
    await applySettings(first, { performanceMode: 'balanced' })

    const restarted = await freshService()
    const settings = restarted.loadSettings()
    // balanced = f16: nothing is said about the cache or flash attention.
    expect(settings).not.toHaveProperty('kv_cache')
    expect(settings).not.toHaveProperty('flash_attention')
  })

  it('conservative mode (preset q8_0) with no pin → RESTART launches with q8_0', async () => {
    // Guards that the reload path carries a preset-derived (not user-pinned) q8_0 too.
    const first = await freshService()
    await applySettings(first, { performanceMode: 'conservative' })

    const restarted = await freshService()
    const settings = restarted.loadSettings()
    expect(settings).toMatchObject({ kv_cache: 'q8_0', flash_attention: true })
  })
})
