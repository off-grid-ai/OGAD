/**
 * Regression tests for the model-sizing math: "Configure for me" once picked the LARGEST fitting model (an 8B at 64K
 * froze a 16GB Mac). These lock the comfortable-fit pick.
 */

import { describe, it, expect } from 'vitest'
import {
  chooseChatModel,
  fitLevel,
  totalBytes,
  recommendedParamCeiling,
  preferredModelIds,
  fitTier,
  isLoadableOnDevice,
  checkOverrideSurvival,
  contextLadder,
  loadAttempts,
  OVERRIDE_SURVIVAL_FLOOR_GB,
  type SizingModel
} from '../model-sizing'

const GB = 1e9

describe('chooseChatModel — the "don\'t pick the biggest" fix', () => {
  const CATALOG: SizingModel[] = [
    {
      id: 'qwen-2b',
      kind: 'vision',
      params: 2,
      minRamGb: 4,
      files: [{ sizeBytes: 1.1 * GB }, { sizeBytes: 0.8 * GB }]
    },
    {
      id: 'gemma-e4b',
      kind: 'vision',
      params: 4,
      minRamGb: 6,
      files: [{ sizeBytes: 4.98 * GB }, { sizeBytes: 0.99 * GB }]
    }, // ~5.97GB
    {
      id: 'qwen-8b',
      kind: 'vision',
      params: 8,
      minRamGb: 8,
      files: [{ sizeBytes: 5.0 * GB }, { sizeBytes: 1.66 * GB }]
    }, // ~6.66GB
    { id: 'qwen-text-4b', kind: 'text', params: 4, minRamGb: 6, files: [{ sizeBytes: 2.7 * GB }] },
    { id: 'sdxl', kind: 'image', params: 3, minRamGb: 6, files: [{ sizeBytes: 7 * GB }] }
  ]

  it('on a 16GB Mac (balanced) picks Gemma E4B, NOT the 8B that froze it', () => {
    const pick = chooseChatModel(CATALOG, 16, 30, 0.38) // budget 6.08GB → 8B (6.66) excluded
    expect(pick?.id).toBe('gemma-e4b')
  })

  it('Conservative mode (tighter budget) drops to a smaller model', () => {
    const pick = chooseChatModel(CATALOG, 16, 30, 0.3) // budget 4.8GB → only the 2B fits comfortably
    expect(pick?.id).toBe('qwen-2b')
  })

  it('Extreme mode (looser budget) allows the 8B', () => {
    const pick = chooseChatModel(CATALOG, 16, 30, 0.55) // budget 8.8GB → 8B fits, vision + largest wins
    expect(pick?.id).toBe('qwen-8b')
  })

  it('never returns an image model as the chat LLM', () => {
    const pick = chooseChatModel(CATALOG, 64, 30, 0.55)
    expect(pick?.kind).not.toBe('image')
  })

  it('falls back to the smallest text/vision model when nothing fits comfortably', () => {
    const tiny = chooseChatModel(CATALOG, 4, 30, 0.1) // 0.4GB budget — nothing comfy
    expect(tiny).not.toBeNull()
    expect(['text', 'vision']).toContain(tiny?.kind)
  })

  it('returns null when the catalog has no text/vision models', () => {
    expect(
      chooseChatModel([{ id: 'x', kind: 'image', files: [{ sizeBytes: GB }] }], 16, 30, 0.5)
    ).toBeNull()
  })
})

describe('recommendedParamCeiling — 16GB must default to a 4B', () => {
  it('a 16GB Mac (reports 16 OR ~17 from totalmem) caps at 4B in balanced', () => {
    expect(recommendedParamCeiling(16, 'balanced')).toBe(4)
    expect(recommendedParamCeiling(17, 'balanced')).toBe(4) // os.totalmem()/1e9 ≈ 17.18 → round 17
  })
  it('an 8B never gets recommended below 24GB — even in Extreme', () => {
    expect(recommendedParamCeiling(16, 'conservative')).toBe(2)
    expect(recommendedParamCeiling(16, 'extreme')).toBe(4) // 16GB Extreme stays 4B, NOT 8B
    expect(recommendedParamCeiling(24, 'balanced')).toBe(8) // 8B starts at 24GB
  })
  it('scales with RAM tiers', () => {
    expect(recommendedParamCeiling(8, 'balanced')).toBe(4) // 8GB class → 4B (weight budget still gates it down on 8GB)
    expect(recommendedParamCeiling(6, 'balanced')).toBe(2) // <8GB
    expect(recommendedParamCeiling(24, 'balanced')).toBe(8)
    expect(recommendedParamCeiling(32, 'balanced')).toBe(14)
    expect(recommendedParamCeiling(64, 'balanced')).toBe(32)
  })

  it('Configure: a 16GB Mac in balanced prefers Qwen 3.5 4B (not the light 2B)', () => {
    // The curated picks are tried before the size heuristic, so balanced must list
    // the 4B first (2B is only the fallback when the weight budget is too tight).
    expect(preferredModelIds(16, 'balanced')[0]).toBe('unsloth/Qwen3.5-4B-GGUF')
    expect(preferredModelIds(16, 'extreme')[0]).toBe('unsloth/Qwen3.5-4B-GGUF')
    expect(preferredModelIds(16, 'conservative')[0]).toBe('unsloth/Qwen3.5-2B-GGUF')
  })

  it('with the ceiling applied, a 16/17GB Mac picks the 4B even when the 8B fits by bytes', () => {
    // 8B weights (6.19GB) DO fit the 17GB balanced disk budget (6.46GB) — only the
    // param ceiling keeps us on the 4B. This is the exact regression we just fixed.
    const catalog: SizingModel[] = [
      {
        id: 'gemma-e4b',
        kind: 'vision',
        params: 4,
        minRamGb: 6,
        files: [{ sizeBytes: 5.97 * GB }]
      },
      { id: 'qwen-8b', kind: 'vision', params: 8, minRamGb: 8, files: [{ sizeBytes: 6.19 * GB }] }
    ]
    const cap = recommendedParamCeiling(17, 'balanced') // 4
    const pick = chooseChatModel(catalog, 17, cap, 0.38)
    expect(pick?.id).toBe('gemma-e4b')
  })
})

describe('fitLevel — RAM-fit badge thresholds', () => {
  it('ok / tight / risky follow the card chip: tight past 65% of RAM, risky past 82%', () => {
    expect(fitLevel(10, 16)).toBe('ok') // 63%: the card says it runs well
    expect(fitLevel(11, 16)).toBe('tight') // 69%
    expect(fitLevel(14, 16)).toBe('risky') // 88%
  })

  it('is the SAME rule the card chip uses (one rule, main + renderer)', async () => {
    // The card chip, the detail panel and the activation warning all read the shared rule, so
    // a model can no longer read as fine on its card and too big when you press Use.
    const shared = await import('../../shared/model-fit')
    expect(fitLevel).toBe(shared.fitLevel)
    for (const gb of [1, 5, 9, 10.4, 11, 13.1, 13.2, 20]) {
      const tier = shared.fitTier(gb, 16)
      const expected = tier === 'wontFit' ? 'risky' : tier === 'tight' ? 'tight' : 'ok'
      expect(fitLevel(gb, 16)).toBe(expected)
    }
  })

  it('totalBytes sums all files (primary + mmproj)', () => {
    expect(
      totalBytes({ kind: 'vision', files: [{ sizeBytes: 2 * GB }, { sizeBytes: 1 * GB }] })
    ).toBe(3 * GB)
  })
})

describe('never-block loading — fitTier / isLoadableOnDevice', () => {
  // On 16GB: soft = 16*0.65 = 10.4, ceil = 16*0.82 = 13.12. easy < 6.24.
  it('buckets weights into easy / fits / tight / wontFit against soft+ceil', () => {
    expect(fitTier(5, 16)).toBe('easy') // 5 < 6.24
    expect(fitTier(8, 16)).toBe('fits') // 6.24 ≤ 8 < 10.4
    expect(fitTier(12, 16)).toBe('tight') // 10.4 ≤ 12 < 13.12
    expect(fitTier(14, 16)).toBe('wontFit') // ≥ 13.12
  })

  it('keeps a model loadable right up to the aggressive ceiling (never hidden early)', () => {
    // A 12GB model on a 16GB Mac is past the balanced comfort budget (10.4) but
    // still loadable via the extreme ceiling + Load anyway — must NOT be hidden.
    expect(isLoadableOnDevice(12, 16)).toBe(true)
    expect(fitTier(12, 16)).toBe('tight')
    // Only a model past the extreme ceiling is truly unloadable.
    expect(isLoadableOnDevice(14, 16)).toBe(false)
  })

  it('the ceiling is the ONLY block — tight still loads, wontFit does not', () => {
    const ram = 24 // soft 15.6, ceil 19.68
    expect(isLoadableOnDevice(18, ram)).toBe(true) // tight but loadable
    expect(isLoadableOnDevice(20, ram)).toBe(false) // past ceil
  })
})

describe('never-block loading — override survival floor (the one true refusal)', () => {
  it('passes an override that still leaves the survival floor free', () => {
    const r = checkOverrideSurvival({ availGb: 6, incomingWeightsGb: 4 })
    expect(r.fits).toBe(true) // 2GB free after ≥ 1GB floor
    expect(r.freeAfterGb).toBeCloseTo(2)
  })

  it('refuses only when the load would drop below the survival floor', () => {
    // 4.5GB free, load 4GB → 0.5GB left < 1GB floor → refuse even with override.
    expect(checkOverrideSurvival({ availGb: 4.5, incomingWeightsGb: 4 }).fits).toBe(false)
    expect(OVERRIDE_SURVIVAL_FLOOR_GB).toBe(1.0)
  })
})

describe('never-block loading — context fallback ladder', () => {
  it('descends by halving from the requested size down to the 2048 floor, 1k-aligned', () => {
    const ladder = contextLadder(32768)
    expect(ladder[0]).toBe(32768)
    expect(ladder[ladder.length - 1]).toBe(2048)
    // strictly descending
    for (let i = 1; i < ladder.length; i++) {
      expect(ladder[i]!).toBeLessThan(ladder[i - 1]!)
    }
    // every rung is 1k-aligned
    for (const c of ladder) {
      expect(c % 1024).toBe(0)
    }
  })

  it('a requested size already at the floor yields just [2048]', () => {
    expect(contextLadder(2048)).toEqual([2048])
    expect(contextLadder(1000)).toEqual([2048]) // clamps up to the floor
  })
})

describe('never-block loading — loadAttempts keeps the selected context', () => {
  it('tries GPU and then CPU at the same selected context', () => {
    const attempts = loadAttempts(16384, 99)
    expect(attempts).toEqual([
      { ctxSize: 16384, gpuLayers: 99, reason: 'requested' },
      { ctxSize: 16384, gpuLayers: 0, reason: 'CPU-only' }
    ])
  })

  it('does not retry a CPU-only request at another context', () => {
    expect(loadAttempts(4096, 0)).toEqual([{ ctxSize: 4096, gpuLayers: 0, reason: 'requested' }])
  })
})
