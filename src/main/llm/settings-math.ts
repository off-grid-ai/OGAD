// Pure inference-settings math, extracted from llm.ts so the mode presets, the
// user-set sampling payload, and the launch-vs-live change decision are a single
// source of truth and unit-testable without Electron/fs. No side effects, no imports
// beyond the shared model-sizing types (which are themselves pure).

import type { LoadSettings } from '@ogai/sdk'
import type { KvCacheType, PerformanceMode } from '../model-sizing'
import {
  llmParallelFlags,
  llmSlotPlan,
  MTP_DRAFT_TOKENS,
  teamBatchFlags,
  type GatewayMode,
  type GpuPlacement,
  type KvShape,
  type LlmSlotInput,
  type SlotPlatform
} from '@offgrid/models'

export type SpeculativeDecodingMode = 'off' | 'ngram' | 'mtp' | 'draft' | 'dflash'

/** Minimum token spacing between llama.cpp context checkpoints (engine default 8192). */
export const CHECKPOINT_MIN_STEP = 2048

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

/** The fully-resolved launch inputs the arg-builder needs. `ctxSize` is already the
 *  EFFECTIVE (RAM-clamped) value — the clamp itself is impure (reads host RAM + weight
 *  file sizes) and stays in LLMService; everything here is a pure function of these
 *  inputs so the terminal artifact (the args array handed to llama-server) is testable. */
export interface LaunchArgsInput {
  cpuOnly?: boolean
  modelPath: string
  mmProjPath: string // empty string = text-only (no --mmproj)
  port: number
  effectiveCtxSize: number // already RAM-clamped
  /** 'auto' passes no -ngl, so llama-server's `--fit` places layers and MoE experts itself.
   *  A number is a manual count (0 = CPU only). */
  gpuLayers?: number | 'auto'
  /** Batch and micro-batch for an MoE that spills its experts to the CPU under Auto (see
   *  spillBatchSize in @offgrid/models). The person's own batch size wins. */
  spillBatch?: number | null
  flashAttn: boolean
  /** The person switched Flash Attention off themselves. A preset's `false` sends nothing and
   *  leaves llama.cpp on auto, which turns it on where the backend supports it. */
  flashAttnOff?: boolean
  kvCacheType: KvCacheType
  threads: number | undefined
  batchSize: number | undefined
  speculativeDecoding?: SpeculativeDecodingMode
  speculativeDraftMax?: number
  draftModelPath?: string
  /** The engine's type for the chosen draft head file; the DFlash family when not given. */
  draftHeadType?: 'draft-dflash' | 'draft-eagle3'
  // Floor on image tokens. GUI-grounding (Qwen-VL / UI-TARS) models need >=1024
  // or they ground inaccurately (llama.cpp warns); undefined = engine default.
  imageMinTokens?: number
  /** Request llama.cpp's model-allocation report for a caller that filters request traces. */
  reportModelPlacement?: boolean
  /** Machine RAM. Sizes the host prompt cache so it cannot crowd a small machine. */
  totalRamBytes?: number
  /** Team mode opens several slots over one unified KV pool; single (the default) keeps one. */
  gatewayMode?: GatewayMode
  /** Team mode's slot inputs: where the model runs, the memory it may use, its sizes and KV
   *  shape (see llmSlotPlan in @offgrid/models). */
  slotPlatform?: SlotPlatform
  /** RAM on a Mac, VRAM on CUDA, in GB. Defaults to totalRamBytes. */
  slotTotalMemoryGb?: number
  slotFreeMemoryMB?: number
  weightsMB?: number
  mmprojMB?: number
  kvShape?: KvShape
  architecture?: string
  recurrentSlotMB?: number
  /** The person's own "requests at once" (unset: Auto). */
  requestedSlots?: number
  /** The person set the KV cache type themselves: team mode keeps it unless it leaves one slot. */
  kvCacheTypeExplicit?: boolean
}

/** The shared slot rule's input for these launch inputs. */
export function slotInput(i: LaunchArgsInput): LlmSlotInput {
  return {
    mode: i.gatewayMode ?? 'single',
    ctxSize: i.effectiveCtxSize,
    speculativeDecoding: i.speculativeDecoding,
    platform: i.slotPlatform,
    totalMemoryGb:
      i.slotTotalMemoryGb ?? (i.totalRamBytes ? i.totalRamBytes / 1024 ** 3 : undefined),
    freeMemoryMB: i.slotFreeMemoryMB,
    weightsMB: i.weightsMB,
    mmprojMB: i.mmprojMB,
    kvShape: i.kvShape,
    architecture: i.architecture,
    kvCacheType: i.kvCacheType,
    kvCacheTypeExplicit: i.kvCacheTypeExplicit,
    recurrentSlotMB: i.recurrentSlotMB,
    requestedSlots: i.requestedSlots
  }
}

/**
 * llama-server keeps recent prompts in host RAM (`--cache-ram`, 8 GB by default) and restores the
 * longest matching prefix, which is what makes a follow-up over the same documents cheap. On a
 * 16 GB machine 8 GB of cache next to the model invites swapping, so it is capped at a quarter of
 * RAM; machines with 32 GB or more keep the engine default.
 */
function promptCacheMiB(totalRamBytes: number | undefined): number | undefined {
  if (!totalRamBytes || !Number.isFinite(totalRamBytes)) return undefined
  const quarter = Math.floor(totalRamBytes / 1024 / 1024 / 4)
  return quarter >= 8192 ? undefined : Math.max(1024, quarter)
}

/** Build the exact argv passed to `llama-server`. Pure: same inputs → same args, no I/O.
 *  This is the single source of truth for launch args, so the KV-cache / flash-attn
 *  coupling (a quantized KV cache forces `--flash-attn on` and sets both -k/-v cache
 *  types) is asserted directly against what the engine actually receives. */
export function buildLaunchArgs(i: LaunchArgsInput): string[] {
  const args = ['-m', i.modelPath]
  if (i.mmProjPath) {
    args.push('--mmproj', i.mmProjPath)
  }
  args.push(
    '--port',
    String(i.port),
    '--host',
    '127.0.0.1',
    ...llmParallelFlags(slotInput(i)),
    '-c',
    // Team mode may grow the shared pool past the person's context so every slot gets its share;
    // it is never smaller. Single mode: exactly the person's context.
    String(llmSlotPlan(slotInput(i)).poolCtx)
  )
  // CPU means CPU only: no device, no layers (a GPU fault's fallback, or the person's choice).
  if (i.cpuOnly) args.push('--device', 'none', '-ngl', '0')
  else if (typeof i.gpuLayers === 'number') args.push('-ngl', String(i.gpuLayers))
  // Hybrid models (Qwen3.5, Bonsai 2) cannot roll recurrent state back past a saved
  // context checkpoint. At the 8192-token default spacing, any edit earlier in a shorter
  // conversation (a dropped screenshot, a compacted turn) re-processes the whole prompt;
  // 2048 caps that re-read at ~2K tokens. Full-attention models create no checkpoints.
  args.push('--checkpoint-min-step', String(CHECKPOINT_MIN_STEP))
  const cacheMiB = promptCacheMiB(i.totalRamBytes)
  if (cacheMiB !== undefined) args.push('--cache-ram', String(cacheMiB))
  // llama.cpp maps its model-allocation INFO messages to verbosity 4.
  if (i.reportModelPlacement) args.push('-lv', '4')
  // Team mode picks the cache types with the slots: the person's own choice is kept unless it
  // leaves one slot; a default follows the team rule (q8_0 when tight, V never q4_0, Gemma f16).
  // Single mode uses the person's choice for both.
  const team = (i.gatewayMode ?? 'single') === 'team'
  const kv = team ? llmSlotPlan(slotInput(i)).kv : { k: i.kvCacheType, v: i.kvCacheType }
  // FlashAttention: faster + lower memory. Required for a quantized KV cache.
  if (i.flashAttn || kv.k !== 'f16' || kv.v !== 'f16') {
    args.push('--flash-attn', 'on')
  } else if (i.flashAttnOff) {
    // Unset, llama.cpp picks auto and usually turns it on, so off has to be said.
    args.push('--flash-attn', 'off')
  }
  // Quantized KV cache (q8_0/q4_0) shrinks the per-token memory footprint — the single
  // biggest lever against memory-overcommit freezes on big contexts.
  if (kv.k !== 'f16' || kv.v !== 'f16') {
    args.push('--cache-type-k', kv.k, '--cache-type-v', kv.v)
  }
  if (typeof i.threads === 'number' && i.threads > 0) {
    args.push('-t', String(i.threads))
  }
  // A batch below 1 aborts llama-server (GGML_ASSERT n_outputs >= 1, llama.cpp#28525): a 0 that
  // reached the settings, from a sync or an old value, falls back to the default batch instead.
  if (typeof i.batchSize === 'number' && Number.isFinite(i.batchSize) && i.batchSize >= 1) {
    args.push('-b', String(Math.floor(i.batchSize)))
  } else if (i.spillBatch) {
    // Experts on the CPU: a wide batch keeps prompt reading on the GPU busy.
    args.push('-b', String(i.spillBatch), '-ub', String(i.spillBatch))
  } else if (team) {
    // Team mode batches prefill wider (one shared rule for every backend); the person's own
    // batch size always wins.
    args.push(...teamBatchFlags(i.slotPlatform))
  }
  if (i.speculativeDecoding === 'ngram') {
    args.push('--spec-type', 'ngram-cache')
  } else if (i.speculativeDecoding === 'mtp') {
    // Auto drafts MTP_DRAFT_TOKENS (3): llama.cpp's own --spec-draft-n-max default (see
    // docs/fastest-settings-sources.md). Larger user-selected limits remain available.
    const draftMax = String(i.speculativeDraftMax || MTP_DRAFT_TOKENS)
    args.push('--spec-type', 'draft-mtp', '--spec-draft-n-max', draftMax)
    if (i.draftModelPath) {
      args.push('--spec-draft-model', i.draftModelPath)
    }
  } else if (
    i.draftModelPath &&
    (i.speculativeDecoding === 'draft' || i.speculativeDecoding === 'dflash')
  ) {
    args.push(
      '--spec-type',
      i.speculativeDecoding === 'dflash' ? (i.draftHeadType ?? 'draft-dflash') : 'draft-simple',
      '--spec-draft-model',
      i.draftModelPath
    )
    if (i.speculativeDraftMax) args.push('--spec-draft-n-max', String(i.speculativeDraftMax))
  }
  if (i.draftModelPath && ['mtp', 'draft', 'dflash'].includes(i.speculativeDecoding ?? '')) {
    // Auto (no layer count) leaves the draft model's placement to the engine too.
    if (i.cpuOnly) args.push('--spec-draft-ngl', '0')
    else if (typeof i.gpuLayers === 'number') args.push('--spec-draft-ngl', String(i.gpuLayers))
  }
  // Grounding models (UI-TARS / Qwen-VL) need a minimum image-token budget or
  // clicks land in the wrong place; only set when a projector is present.
  if (i.mmProjPath && typeof i.imageMinTokens === 'number') {
    args.push('--image-min-tokens', String(i.imageMinTokens))
  }
  return args
}

/** The same launch inputs as the settings the OGAI-E SDK loads a llama.cpp model with (`ai.load`).
 *  The model, its projector, the port and the log level are not settings: OGAI-E sets those itself. */
export function buildLoadSettings(i: LaunchArgsInput): LoadSettings {
  const plan = llmSlotPlan(slotInput(i))
  const team = (i.gatewayMode ?? 'single') === 'team'
  const kv = team ? plan.kv : { k: i.kvCacheType, v: i.kvCacheType }
  const packed = kv.k !== 'f16' || kv.v !== 'f16'
  const cacheMiB = promptCacheMiB(i.totalRamBytes)
  const settings: LoadSettings = {
    context: plan.poolCtx,
    parallel: plan.slots,
    // Team mode: one pool, so a long chat can use what the others leave.
    ...(plan.slots > 1 ? { shared_context: true } : {}),
    checkpoint_step: CHECKPOINT_MIN_STEP
  }
  if (i.cpuOnly) Object.assign(settings, { device: 'cpu', gpu_layers: 0 })
  else if (typeof i.gpuLayers === 'number') settings.gpu_layers = i.gpuLayers
  if (cacheMiB !== undefined) settings.prompt_cache_mib = cacheMiB
  if (packed) settings.kv_cache = kv
  if (i.flashAttn || packed) settings.flash_attention = true
  else if (i.flashAttnOff) settings.flash_attention = false
  if (typeof i.threads === 'number' && i.threads > 0) settings.threads = i.threads
  if (typeof i.batchSize === 'number' && Number.isFinite(i.batchSize) && i.batchSize >= 1) {
    settings.batch = Math.floor(i.batchSize)
  } else if (i.spillBatch) {
    Object.assign(settings, { batch: i.spillBatch, micro_batch: i.spillBatch })
  } else if (team) {
    const flags = teamBatchFlags(i.slotPlatform)
    const after = (flag: string): number | undefined =>
      flags.includes(flag) ? Number(flags[flags.indexOf(flag) + 1]) : undefined
    const batch = after('-b')
    const micro = after('-ub')
    if (batch !== undefined) settings.batch = batch
    if (micro !== undefined) settings.micro_batch = micro
  }
  if (i.speculativeDecoding === 'ngram') {
    settings.speculative = { kind: 'ngram' }
  } else if (i.speculativeDecoding === 'mtp') {
    settings.speculative = {
      kind: 'mtp',
      max: i.speculativeDraftMax || MTP_DRAFT_TOKENS,
      ...(i.draftModelPath ? { model: i.draftModelPath } : {})
    }
  } else if (
    i.draftModelPath &&
    (i.speculativeDecoding === 'draft' || i.speculativeDecoding === 'dflash')
  ) {
    settings.speculative = {
      kind:
        i.speculativeDecoding === 'draft'
          ? 'draft'
          : i.draftHeadType === 'draft-eagle3'
            ? 'eagle3'
            : 'dflash',
      model: i.draftModelPath,
      ...(i.speculativeDraftMax ? { max: i.speculativeDraftMax } : {})
    }
  }
  if (i.mmProjPath && typeof i.imageMinTokens === 'number')
    settings.image_min_tokens = i.imageMinTokens
  return settings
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
