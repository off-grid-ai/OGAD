// Pure inference-settings math, extracted from llm.ts so the mode presets, the
// user-set sampling payload, and the launch-vs-live change decision are a single
// source of truth and unit-testable without Electron/fs. No side effects, no imports
// beyond the shared model-sizing types (which are themselves pure).

import type { LoadSettings } from '@ogai/sdk'
import type { KvCacheType, PerformanceMode } from '../model-sizing'
import type { GatewayMode } from '@offgrid/models'
import type { GpuPlacement } from 'ogai-e'

export type SpeculativeDecodingMode = 'off' | 'ngram' | 'mtp' | 'draft' | 'dflash'

// Friendly presets that decide how much of the machine the local model uses.
// Conservative leaves lots of headroom (safest on small / busy machines); Extreme
// pushes context/memory for max capability. The RAM clamp still applies on top, so
// even Extreme can't overcommit into a freeze. Context is a CEILING, not a
// fill-the-RAM target: a big context means a big KV cache (the bulk of the server's
// memory), so defaults stay modest. Conservative also quantizes the KV cache (q8_0)
// to roughly halve it.
export const MODE_PRESETS: Record<
  PerformanceMode,
  { ctxSize: number; kvCacheType: KvCacheType; flashAttn: boolean }
> = {
  conservative: { ctxSize: 8192, kvCacheType: 'q8_0', flashAttn: true },
  balanced: { ctxSize: 16384, kvCacheType: 'f16', flashAttn: false },
  extreme: { ctxSize: 65536, kvCacheType: 'f16', flashAttn: false }
}

/** The launch-time fields a mode preset governs. These are the ones a user can ALSO
 *  set granularly (KV control, context slider, flash-attn toggle), so the preset and
 *  the granular control contend for the same keys. `userExplicit` records which the
 *  user has pinned, so a preset never clobbers a pinned choice. */
export type PresetField = 'ctxSize' | 'kvCacheType' | 'flashAttn'

/** The launch-time state a mode preset merges into. */
export interface PresetState {
  ctxSize: number
  kvCacheType: KvCacheType
  flashAttn: boolean
}

/** Apply a performance-mode preset by MERGING, not clobbering: a field the user has
 *  explicitly pinned (`userExplicit`) keeps its current value; every other field takes
 *  the preset value. This is the fix for the "explicit q8_0 reverts to f16 on every
 *  restart / mode re-pick" bug — the mode preset and the granular KV control both own
 *  kvCacheType/flashAttn/ctxSize, and before this the preset always won and persisted
 *  the clobber. Pure: no side effects, returns a fresh state.
 *
 * Note the invariant restored by the caller (kept out here to keep this a pure merge):
 * a quantized KV cache requires flash-attn. That coupling lives at the call site so
 * this function stays a plain field-wise merge that's trivially testable. */
export function applyModePreset(
  current: PresetState,
  mode: PerformanceMode,
  userExplicit: ReadonlySet<PresetField>
): PresetState {
  const p = MODE_PRESETS[mode]
  return {
    ctxSize: userExplicit.has('ctxSize') ? current.ctxSize : p.ctxSize,
    kvCacheType: userExplicit.has('kvCacheType') ? current.kvCacheType : p.kvCacheType,
    flashAttn: userExplicit.has('flashAttn') ? current.flashAttn : p.flashAttn
  }
}

/** The tunable inference state that the sampling/launch math reads. Matches the
 *  private fields on LLMService so it can pass `this` straight in. */
export interface SamplingState {
  topP: number | undefined
  topK: number | undefined
  minP: number | undefined
  repeatPenalty: number | undefined
}

/** Sampling params to merge into a request payload - ONLY those the user actually
 *  set (undefined = let llama.cpp use its default). */
export function samplingPayload(s: SamplingState): Record<string, number> {
  const p: Record<string, number> = {}
  if (typeof s.topP === 'number') p.top_p = s.topP
  if (typeof s.topK === 'number') p.top_k = s.topK
  if (typeof s.minP === 'number') p.min_p = s.minP
  if (typeof s.repeatPenalty === 'number') p.repeat_penalty = s.repeatPenalty
  return p
}

/** The launch-time settings a patch is compared against to decide whether a respawn
 *  is needed. */
export interface LaunchState {
  ctxSize: number
  kvCacheType: KvCacheType
  flashAttn: boolean
  gpuLayers: number
  gpuPlacement?: GpuPlacement
  threads: number | undefined
  batchSize: number | undefined
  speculativeDecoding?: SpeculativeDecodingMode
  speculativeDraftMax?: number
  draftModel?: string
  gatewayMode?: GatewayMode
  gatewayClients?: number | null
}

/** What a chat model is loaded with: the person's settings, and the files they come to. */
export interface LoadInput {
  context: number
  /** 'auto' leaves the layers to the engine. A number is the person's own count (0 = processor only). */
  gpuLayers?: number | 'auto'
  flashAttn: boolean
  /** The person switched Flash Attention off themselves. A preset's `false` says nothing. */
  flashAttnOff?: boolean
  kvCacheType: KvCacheType
  /** The person set the KV cache type themselves. */
  kvCacheTypeExplicit?: boolean
  threads?: number
  batchSize?: number
  speculativeDecoding?: SpeculativeDecodingMode
  speculativeDraftMax?: number
  draftModelPath?: string
  /** The kind of the chosen draft head file; the DFlash family when not given. */
  draftHeadType?: 'draft-dflash' | 'draft-eagle3'
  gatewayMode?: GatewayMode
  /** The person's own "requests at once" (unset: Auto). */
  requestedSlots?: number
}

/** The person's settings as OGAI-E's (`ai.load`). Only what they chose is said: OGAI-E decides the rest for this model and
 *  computer, such as its prompt cache, its batches, and how many chats share it. */
export function buildLoadSettings(i: LoadInput): LoadSettings {
  const team = i.gatewayMode === 'team'
  const packed = i.kvCacheType !== 'f16'
  const settings: LoadSettings = {
    context: i.context,
    parallel: !team ? 1 : i.requestedSlots === undefined ? 'auto' : { up_to: i.requestedSlots }
  }
  if (typeof i.gpuLayers === 'number') settings.gpu_layers = i.gpuLayers
  // In team mode OGAI-E may pack the cache to fit more chats, unless the person chose how it is kept.
  if (team ? i.kvCacheTypeExplicit : packed) settings.kv_cache = i.kvCacheType
  // A packed cache runs with Flash Attention only, so it wins over having switched that off.
  if (i.flashAttn) settings.flash_attention = true
  else if (i.flashAttnOff && !packed) settings.flash_attention = false
  // A 0 that a sync or an old version saved is no choice.
  if (i.threads && i.threads > 0) settings.threads = i.threads
  if (i.batchSize && i.batchSize >= 1) settings.batch = Math.floor(i.batchSize)
  const speculative = speculativeOf(i)
  if (speculative) settings.speculative = speculative
  return settings
}

function speculativeOf(i: LoadInput): LoadSettings['speculative'] {
  const model = i.draftModelPath
  const max = i.speculativeDraftMax ? { max: i.speculativeDraftMax } : {}
  switch (i.speculativeDecoding) {
    case 'ngram':
      return { kind: 'ngram' }
    case 'mtp':
      return { kind: 'mtp', ...max, ...(model ? { model } : {}) }
    case 'draft':
      return model ? { kind: 'draft', model, ...max } : undefined
    case 'dflash':
      return model
        ? { kind: i.draftHeadType === 'draft-eagle3' ? 'eagle3' : 'dflash', model, ...max }
        : undefined
    default:
      return undefined
  }
}

/** Whether a settings patch changes any LAUNCH-TIME arg (context, KV-cache type,
 *  flash-attn, GPU layers, threads, batch) and therefore needs a server respawn.
 *  `modeChanged` forces true (a mode switch always rewrites launch args). A field
 *  only counts when present in the patch AND different from current. */
export function launchArgsChanged(
  patch: {
    ctxSize?: number
    kvCacheType?: KvCacheType
    flashAttn?: boolean
    gpuLayers?: number
    gpuPlacement?: GpuPlacement
    threads?: number
    batchSize?: number
    speculativeDecoding?: SpeculativeDecodingMode
    speculativeDraftMax?: number
    draftModel?: string
    gatewayMode?: GatewayMode
    gatewayClients?: number | null
  },
  current: LaunchState,
  modeChanged: boolean
): boolean {
  return (
    modeChanged ||
    (typeof patch.ctxSize === 'number' && patch.ctxSize !== current.ctxSize) ||
    (patch.kvCacheType !== undefined && patch.kvCacheType !== current.kvCacheType) ||
    (typeof patch.flashAttn === 'boolean' && patch.flashAttn !== current.flashAttn) ||
    (typeof patch.gpuLayers === 'number' && patch.gpuLayers !== current.gpuLayers) ||
    (patch.gpuPlacement !== undefined && patch.gpuPlacement !== (current.gpuPlacement ?? 'auto')) ||
    (typeof patch.threads === 'number' && patch.threads !== current.threads) ||
    (typeof patch.batchSize === 'number' && patch.batchSize !== current.batchSize) ||
    (patch.speculativeDecoding !== undefined &&
      patch.speculativeDecoding !== current.speculativeDecoding) ||
    (typeof patch.speculativeDraftMax === 'number' &&
      patch.speculativeDraftMax !== (current.speculativeDraftMax ?? 0)) ||
    (typeof patch.draftModel === 'string' && patch.draftModel !== current.draftModel) ||
    (patch.gatewayMode !== undefined && patch.gatewayMode !== (current.gatewayMode ?? 'single')) ||
    (patch.gatewayClients !== undefined &&
      patch.gatewayClients !== (current.gatewayClients ?? null))
  )
}
