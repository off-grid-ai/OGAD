/**
 * Tests for the inference-settings math extracted from llm.ts: the mode presets,
 * the user-set sampling payload (undefined = omit), and the launch-vs-live change
 * decision that governs whether setSettings respawns the server. One case per branch.
 */

import { describe, it, expect } from 'vitest'
import {
  MODE_PRESETS,
  samplingPayload,
  launchArgsChanged,
  buildLaunchArgs,
  CHECKPOINT_MIN_STEP,
  type LaunchArgsInput,
  type LaunchState
} from '../settings-math'

const baseArgs = (over: Partial<LaunchArgsInput> = {}): LaunchArgsInput => ({
  modelPath: '/m/model.gguf',
  mmProjPath: '',
  port: 8439,
  effectiveCtxSize: 16384,
  gpuLayers: 99,
  flashAttn: false,
  kvCacheType: 'f16',
  threads: undefined,
  batchSize: undefined,
  ...over
})

describe('buildLaunchArgs context checkpoints', () => {
  it('spaces checkpoints 2048 tokens apart so an earlier edit re-reads at most ~2K tokens', () => {
    const args = buildLaunchArgs(baseArgs())
    const i = args.indexOf('--checkpoint-min-step')
    expect(i).toBeGreaterThan(-1)
    expect(args[i + 1]).toBe(String(CHECKPOINT_MIN_STEP))
    expect(CHECKPOINT_MIN_STEP).toBe(2048)
  })
})

describe('buildLaunchArgs batch size', () => {
  const batch = (args: string[]): string | undefined => {
    const i = args.indexOf('-b')
    return i === -1 ? undefined : args[i + 1]
  }
  it("passes the person's batch size", () => {
    expect(batch(buildLaunchArgs(baseArgs({ batchSize: 512 })))).toBe('512')
  })
  it('never passes a batch below 1, which aborts llama-server: the default batch is used', () => {
    for (const batchSize of [0, -1, 0.5, Number.NaN]) {
      expect(batch(buildLaunchArgs(baseArgs({ batchSize })))).toBeUndefined()
    }
  })
})

describe('buildLaunchArgs flash attention', () => {
  const flash = (args: string[]): string | undefined => {
    const i = args.indexOf('--flash-attn')
    return i === -1 ? undefined : args[i + 1]
  }
  it('a preset off sends nothing, so llama.cpp stays on auto', () => {
    expect(flash(buildLaunchArgs(baseArgs()))).toBeUndefined()
  })
  it('off chosen by the person is sent, since auto would turn it on', () => {
    expect(flash(buildLaunchArgs(baseArgs({ flashAttnOff: true })))).toBe('off')
  })
  it('a quantized KV cache still needs it on, whatever was chosen', () => {
    expect(flash(buildLaunchArgs(baseArgs({ flashAttnOff: true, kvCacheType: 'q8_0' })))).toBe('on')
  })
})

describe('buildLaunchArgs image-min-tokens', () => {
  it('adds --image-min-tokens only with a projector AND a set floor (grounder)', () => {
    const args = buildLaunchArgs(
      baseArgs({ mmProjPath: '/m/UI-TARS.mmproj.gguf', imageMinTokens: 1024 })
    )
    const i = args.indexOf('--image-min-tokens')
    expect(i).toBeGreaterThan(-1)
    expect(args[i + 1]).toBe('1024')
    expect(args).toContain('--mmproj')
  })

  it('omits --image-min-tokens for a text-only model even if a floor is passed', () => {
    // No projector -> the flag would be meaningless.
    const args = buildLaunchArgs(baseArgs({ mmProjPath: '', imageMinTokens: 1024 }))
    expect(args).not.toContain('--image-min-tokens')
  })

  it('omits --image-min-tokens for a general vision model (no floor set)', () => {
    const args = buildLaunchArgs(baseArgs({ mmProjPath: '/m/gemma.mmproj.gguf' }))
    expect(args).not.toContain('--image-min-tokens')
  })
})

describe('MODE_PRESETS', () => {
  it('conservative quantizes the KV cache (q8_0) with flash-attn and a modest ctx', () => {
    expect(MODE_PRESETS.conservative).toEqual({
      ctxSize: 8192,
      kvCacheType: 'q8_0',
      flashAttn: true
    })
  })
  it('balanced preserves prior behavior (16k f16, no flash-attn)', () => {
    expect(MODE_PRESETS.balanced).toEqual({ ctxSize: 16384, kvCacheType: 'f16', flashAttn: false })
  })
  it('extreme pushes context to 64k', () => {
    expect(MODE_PRESETS.extreme).toEqual({ ctxSize: 65536, kvCacheType: 'f16', flashAttn: false })
  })
})

describe('samplingPayload', () => {
  it('omits every param the user has not set (all undefined -> empty)', () => {
    expect(
      samplingPayload({
        topP: undefined,
        topK: undefined,
        minP: undefined,
        repeatPenalty: undefined
      })
    ).toEqual({})
  })

  it('includes only the set params, mapped to llama.cpp keys', () => {
    expect(
      samplingPayload({ topP: 0.9, topK: undefined, minP: 0.05, repeatPenalty: undefined })
    ).toEqual({ top_p: 0.9, min_p: 0.05 })
  })

  it('maps all four when all set', () => {
    expect(samplingPayload({ topP: 0.8, topK: 40, minP: 0.02, repeatPenalty: 1.1 })).toEqual({
      top_p: 0.8,
      top_k: 40,
      min_p: 0.02,
      repeat_penalty: 1.1
    })
  })

  it('includes a zero value (0 is a set number, not "unset")', () => {
    expect(
      samplingPayload({ topP: 0, topK: undefined, minP: undefined, repeatPenalty: undefined })
    ).toEqual({ top_p: 0 })
  })
})

const CURRENT: LaunchState = {
  ctxSize: 16384,
  kvCacheType: 'f16',
  flashAttn: false,
  gpuLayers: 99,
  threads: undefined,
  batchSize: undefined
}

describe('launchArgsChanged', () => {
  it('true when a mode change forces it, even with an empty patch', () => {
    expect(launchArgsChanged({}, CURRENT, true)).toBe(true)
  })

  it('false for an empty patch and no mode change', () => {
    expect(launchArgsChanged({}, CURRENT, false)).toBe(false)
  })

  it('false when a launch field is present but equals the current value', () => {
    expect(launchArgsChanged({ ctxSize: 16384, gpuLayers: 99 }, CURRENT, false)).toBe(false)
  })

  it('true when ctxSize differs', () => {
    expect(launchArgsChanged({ ctxSize: 32768 }, CURRENT, false)).toBe(true)
  })

  it('true when kvCacheType differs', () => {
    expect(launchArgsChanged({ kvCacheType: 'q8_0' }, CURRENT, false)).toBe(true)
  })

  it('true when flashAttn differs', () => {
    expect(launchArgsChanged({ flashAttn: true }, CURRENT, false)).toBe(true)
  })

  it('true when gpuLayers differs', () => {
    expect(launchArgsChanged({ gpuLayers: 0 }, CURRENT, false)).toBe(true)
  })

  it('true when threads is newly set (current undefined)', () => {
    expect(launchArgsChanged({ threads: 8 }, CURRENT, false)).toBe(true)
  })

  it('true when batchSize is newly set (current undefined)', () => {
    expect(launchArgsChanged({ batchSize: 512 }, CURRENT, false)).toBe(true)
  })

  it('ignores non-launch fields (temperature etc are not in the patch shape here)', () => {
    // Only launch fields are inspected - a patch with just a matching ctxSize is no-change.
    expect(launchArgsChanged({ ctxSize: CURRENT.ctxSize }, CURRENT, false)).toBe(false)
  })
})
