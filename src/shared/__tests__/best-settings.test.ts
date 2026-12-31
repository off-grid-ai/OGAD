import { describe, expect, it } from 'vitest'
import {
  bestSettingsFingerprint,
  isSpeedSettingsPatch,
  matchesBestSettings,
  planBestSettings,
  type MachineProfile
} from '../best-settings'

const appleM5: MachineProfile = {
  platform: 'darwin',
  cpuModel: 'Apple M5',
  performanceCores: 4,
  totalRamGb: 32,
  gpu: 'Metal'
}
const qwen9b = { weightsGb: 6.4, supportsMtp: true, modelMaxCtx: 262_144 }

describe('planBestSettings', () => {
  it('plans an Intel Mac as a processor-only computer', () => {
    const intel = { ...appleM5, cpuModel: 'Intel Core i7', performanceCores: 6, gpu: null }
    const plan = planBestSettings(intel, qwen9b)
    const pc = planBestSettings({ ...intel, platform: 'linux' }, qwen9b)
    expect(plan.chat).toEqual(pc.chat)
    expect(plan.summary.join(' ')).not.toMatch(/Metal|GPU \(/)
  })

  it('lets every engine pick its fastest backend, with MTP, a full-precision cache and warm engines on a 32 GB Mac', () => {
    const plan = planBestSettings(appleM5, qwen9b)

    expect(plan.chat).toEqual({
      gpuPlacement: 'auto',
      gpuLayers: 99,
      flashAttn: true,
      kvCacheType: 'f16',
      ctxSize: 16_384,
      threads: 0,
      speculativeDecoding: 'mtp',
      speculativeDraftMax: 3,
      draftModel: ''
    })
    expect(Object.values(plan.backends)).toEqual(Array(8).fill('auto'))
    expect(plan.residency).toEqual({
      image: 'resident',
      stt: 'resident',
      tts: 'resident',
      embeddings: 'resident'
    })
    expect(plan.screenshotSize).toBe('balanced')
    expect(plan.summary[0]).toBe(
      'Chat and vision run on the Apple M5 GPU (Metal) with automatic GPU placement, MTP with 3 draft tokens, a full-precision (f16) cache and a 16K context.'
    )
    expect(plan.summary[1]).toBe('Auto picks the fastest processor that works on this computer.')
    expect(plan.summary[2]).toBe(
      'Kept ready in memory: image generation, transcription, voice, search.'
    )
  })

  it('leaves an NVIDIA PC on Auto, which tries CUDA first wherever it can run', () => {
    const plan = planBestSettings(
      {
        platform: 'win32',
        cpuModel: 'AMD Ryzen 9',
        performanceCores: 8,
        totalRamGb: 64,
        gpu: 'CUDA'
      },
      qwen9b
    )

    expect(Object.values(plan.backends)).toEqual(Array(8).fill('auto'))
    expect(plan.chat.gpuPlacement).toBe('auto')
    expect(plan.chat.gpuLayers).toBe(99)
  })

  it('leaves a Linux Vulkan GPU on Auto, which tries Vulkan before the CPU', () => {
    const plan = planBestSettings(
      {
        platform: 'linux',
        cpuModel: 'Intel Core i7',
        performanceCores: 6,
        totalRamGb: 16,
        gpu: 'Vulkan'
      },
      qwen9b
    )

    expect(plan.backends.llm).toBe('auto')
    expect(plan.backends.stt).toBe('auto')
    expect(plan.backends.tts).toBe('auto')
    expect(plan.backends.embeddings).toBe('auto')
    expect(plan.residency).toEqual({ stt: 'resident', tts: 'resident', embeddings: 'resident' })
  })

  it('runs on the performance cores and quantizes the cache when there is no GPU and little memory', () => {
    const plan = planBestSettings(
      {
        platform: 'linux',
        cpuModel: 'Intel Core i5',
        performanceCores: 4,
        totalRamGb: 8,
        gpu: null
      },
      { weightsGb: 2.5, supportsMtp: false, modelMaxCtx: 32_768 }
    )

    expect(plan.chat).toMatchObject({
      gpuLayers: 0,
      threads: 4,
      kvCacheType: 'q4_0',
      // No MTP head: no speculation, the engine default.
      speculativeDecoding: 'off',
      speculativeDraftMax: 0
    })
    expect(Object.values(plan.backends)).toEqual(Array(8).fill('auto'))
    expect(plan.residency).toEqual({})
    expect(plan.summary[0]).toContain('4 CPU threads')
  })

  it('fits Bonsai 2 27B on a 16 GB Mac by halving the cache', () => {
    const plan = planBestSettings(
      { ...appleM5, totalRamGb: 16 },
      { weightsGb: 7.5, supportsMtp: false, modelMaxCtx: 262_144 }
    )

    expect(plan.chat.kvCacheType).toBe('q8_0')
    expect(plan.chat.ctxSize).toBe(16_384)
    expect(plan.chat.speculativeDecoding).toBe('off')
  })

  it('never asks for more context than the model was trained on', () => {
    const plan = planBestSettings(appleM5, { ...qwen9b, modelMaxCtx: 8_192 })

    expect(plan.chat.ctxSize).toBe(8_192)
  })

  it('reports the plan as applied only when every chosen setting is in place', () => {
    const plan = planBestSettings(appleM5, qwen9b)
    const current = {
      chat: { ...plan.chat, draftModel: undefined, temperature: 0.7 },
      backends: plan.backends,
      residency: { ...plan.residency, llm: 'resident' },
      screenshotSize: 'balanced',
      videoMemory: plan.videoMemory
    }

    expect(matchesBestSettings(plan, current)).toBe(true)
    expect(
      matchesBestSettings(plan, { ...current, chat: { ...current.chat, kvCacheType: 'q4_0' } })
    ).toBe(false)
    expect(
      matchesBestSettings(plan, { ...current, backends: { ...plan.backends, llm: 'cpu' } })
    ).toBe(false)
    expect(matchesBestSettings(plan, { ...current, residency: {} })).toBe(false)
    expect(matchesBestSettings(plan, { ...current, screenshotSize: 'large' })).toBe(false)
    expect(matchesBestSettings(plan, { ...current, videoMemory: undefined })).toBe(false)
  })
})

describe('planBestSettings speculation and placement', () => {
  const cudaPc = (gpuMemoryGb: number | null): MachineProfile => ({
    platform: 'win32',
    cpuModel: 'AMD Ryzen 9',
    performanceCores: 8,
    totalRamGb: 64,
    gpu: 'CUDA',
    gpuMemoryGb
  })
  const moe = { weightsGb: 18, supportsMtp: true, modelMaxCtx: 262_144, isMoe: true }

  it('turns MTP on only when the whole model fits in VRAM', () => {
    expect(planBestSettings(cudaPc(32), moe).chat).toMatchObject({
      gpuPlacement: 'auto',
      speculativeDecoding: 'mtp',
      speculativeDraftMax: 3
    })
    // On a 12 GB card the experts spill to the CPU: the MTP head would cost VRAM and slow decoding,
    // so speculation is off.
    expect(planBestSettings(cudaPc(12), moe).chat).toMatchObject({
      gpuPlacement: 'auto',
      speculativeDecoding: 'off',
      speculativeDraftMax: 0
    })
    // VRAM the engine did not report never counts as fitting.
    expect(planBestSettings(cudaPc(null), moe).chat.speculativeDecoding).toBe('off')
  })

  it('keeps MTP on a CPU-only machine, where no VRAM is shared with the head', () => {
    const cpuPc: MachineProfile = {
      platform: 'linux',
      cpuModel: 'Intel Core i7',
      performanceCores: 6,
      totalRamGb: 32,
      gpu: null
    }
    expect(planBestSettings(cpuPc, qwen9b).chat).toMatchObject({
      gpuLayers: 0,
      threads: 6,
      speculativeDecoding: 'mtp',
      speculativeDraftMax: 3
    })
  })

  it('turns speculation off for a model without an MTP head', () => {
    const plan = planBestSettings(cudaPc(32), { ...moe, supportsMtp: false })
    expect(plan.chat.speculativeDecoding).toBe('off')
    expect(plan.summary[0]).toContain('no speculative decoding')
  })

  it("keeps the person's DFlash or draft-model choice", () => {
    const plan = planBestSettings(appleM5, {
      ...qwen9b,
      ownSpeculation: { mode: 'dflash', draftModel: 'Qwen3.5-9B-DFlash.gguf', draftMax: 6 }
    })
    expect(plan.chat).toMatchObject({
      speculativeDecoding: 'dflash',
      draftModel: 'Qwen3.5-9B-DFlash.gguf',
      speculativeDraftMax: 6
    })
  })
})

describe('isSpeedSettingsPatch', () => {
  it('counts engine and memory changes but not answer or sampling changes', () => {
    expect(isSpeedSettingsPatch({ kvCacheType: 'q8_0' })).toBe(true)
    expect(isSpeedSettingsPatch({ speculativeDecoding: 'off' })).toBe(true)
    expect(isSpeedSettingsPatch({ performanceMode: 'extreme' })).toBe(true)
    expect(isSpeedSettingsPatch({ gpuPlacement: 'manual' })).toBe(true)
    expect(isSpeedSettingsPatch({ temperature: 0.4, topK: 20 })).toBe(false)
  })
})

describe('bestSettingsFingerprint', () => {
  it('changes when the GPU or the chat model changes', () => {
    const base = bestSettingsFingerprint(appleM5, 'Qwen3.5-9B-Q4_K_M.gguf')

    expect(bestSettingsFingerprint(appleM5, 'Qwen3.5-9B-Q4_K_M.gguf')).toBe(base)
    expect(bestSettingsFingerprint(appleM5, 'Ternary-Bonsai-2-27B-PTQ1_0.gguf')).not.toBe(base)
    expect(bestSettingsFingerprint({ ...appleM5, gpu: null }, 'Qwen3.5-9B-Q4_K_M.gguf')).not.toBe(
      base
    )
  })
})
