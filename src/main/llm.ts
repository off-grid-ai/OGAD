import { totalmem } from 'os'
import { cpuQuota, usableCpuCount } from './cpu-cores'
import { settingsChanged } from './settings-version'
import { budgetChange, speculativePatch, speculativeOptions } from '../shared/text-settings-rules'
import type { RuntimeBackend } from '../shared/runtime-backends'
import { remoteTextVision } from '../shared/model-settings-rules'
import { parseNativeBackend } from './runtime-backends'
import { spawn, execSync, ChildProcess } from 'child_process'
import { Mutex } from 'async-mutex'
import { runExclusiveAbortable } from './llm/abortable-exclusive'
import { prepareModelMemory, registerModelEvictor } from './model-memory'
import { callHook } from './bootstrap/hookRegistry'
import path from 'path'
import { recordAIRequest, currentAIRequest } from './ai-request-log'
import { reportLlamaServerCrash, reportModelLoadStart } from './analytics'
import * as fs from 'fs'
import { modelMetadataFile, resolveModelReference } from './model-paths'
import {
  modelsDir as getModelsDir,
  binRoots,
  exe,
  isPackaged,
  isPackagedHost,
  requireModelStorage,
  engineBuild
} from './runtime-env'
import { reapOrphanProcessesOnPort, type PortReapResult } from './kill-orphan-port'
import { loadAttempts, type KvCacheType, type PerformanceMode } from './model-sizing'
import { resolveMaxTokens, maxTokensForWire, MAX_TOKENS_AUTO } from './llm/gen-params'
import {
  classifyLlamaError,
  modelPortConflictReason,
  GPU_FAULT_PATTERN,
  windowsDllMissingExit
} from './llama-error'
import type { ManagedRuntime } from './runtime-manager'
import { LLAMA_SERVER_PORT } from '../shared/ports'
import { GenerationFailure } from './generation-failure'
import {
  engineConnection,
  engineModelBytes,
  engineModelContext,
  engineModelOf,
  isEngineConnection,
  type EngineModel
} from './llm/engine-model'
import { engineChat } from './llm/engine-chat'
import { ogaiChat } from './llm/ogai-chat'
import {
  DEFAULT_CTX_SIZE,
  DEFAULT_MAX_TOOL_CALLS,
  normalizeMaxToolCalls
} from '../shared/llm-defaults'
import {
  REASONING_BUDGET_AUTO,
  reasoningBudgetPayload,
  backendReasonText,
  type NativeBackend,
  isGatewayMode,
  llmSlotPlan,
  modelFitsGpu,
  mtpHeadForPrimaryFile,
  spillBatchSize,
  METAL_WORKING_SET_SHARE,
  type GatewayMode,
  type GpuPlacement,
  type LlmSlotPlan,
  type SpeedDeviceClass,
  modelThinkingOf,
  thinkingSupportOf,
  withModelThinking,
  type ModelThinking,
  type ModelThinkingMap,
  type ThinkingSupport
} from '@offgrid/models'
import { liveMemory } from './runtime-manager'
import { ranOnLabel } from './llm/ran-on-label'
import { filesMB } from './model-footprint'
import { cudaVramMB } from './llm/vram-probe'
import { slotInput } from './llm/settings-math'
import type { EngineAccelerator } from '../shared/engine-accelerator'
import {
  applyModePreset,
  samplingPayload,
  launchArgsChanged,
  buildLaunchArgs,
  type PresetField,
  type SpeculativeDecodingMode
} from './llm/settings-math'
import { buildMessages, thinkingPayload, type ChatMessage } from './llm/chat-payload'
import { readImages } from './llm/read-images'
import { detectThinkingDialect, type ThinkingDialect } from './llm/thinking-dialect'
import { isValidGgufFile } from './models/gguf'
import { CATALOG, CHAT_ENGINE_NAMES, isGrounderModel } from '@offgrid/models'
import {
  parseGgufMetadata,
  readGgufContextLength,
  readGgufExpertCount,
  readGgufKvShape,
  readGgufMtpSupport,
  readGgufDraftIdentity,
  draftCompatibility,
  draftHeadType
} from './models/gguf-metadata'
import {
  dflashFileName,
  isMtpFileName,
  isProjectorFileName,
  primaryFileName,
  type CatalogEntry
} from './models/catalog-logic'
import { pickFreePort, isPortFree, preferredPort, onIsolatedProfile } from './free-port'
import { ModelServerError, postCompletionOnce } from './llm/http-post'
import { modalityQueue } from './modality-queue/queue'
import { engineSpawnEnv } from './llm/spawn-env'
import { npuCacheDir, npuCompileKey, npuCompiler, type NpuCompileJob } from './npu-compile'
import { gpuDeviceAvailable, offloadedLayerShare, probedGpuMemoryMB } from './llm/gpu-device-probe'
import { shouldAutoRecover } from './llm/crash-policy'
import { engineCandidates, nativeLadder, runsOffLadder, type NativeStep } from './backend-facts'
import { ogaiEPackDir, ogaiEServerPath } from './ogai-e'
import { modelStartupQuietLimit, startupStalled } from './llm/startup-timeout'
import { waitForEngineResumeHealth } from './engine-resume-health'
import { getBackendPreference, requestBackendPreference } from './backend-preferences'
import { streamCompletion, type StreamResult } from './llm/stream'
import type { AssembledToolCall } from './llm/sse-stream'
import {
  isLocalModelServer,
  nativeToolPlannerUnavailableMessage,
  remoteContextWindow,
  remoteNativeToolCapability,
  remoteReasoningCapability,
  streamRemoteChatCompletion,
  type RemoteTextModelConnection
} from './llm/remote-chat'
import {
  terminateEngine,
  ENGINE_TEARDOWN_GRACE_MS,
  type TeardownOutcome
} from './llm/engine-teardown'
import { emitChangedLlmSettings } from './sync-mutation'
import { loadGatedVisionModelAdapter } from './vision/model-adapters/registry'
import type { VisionModelArtifacts } from './vision/model-adapters/types'
import { getActiveRemoteVisionServer } from './vision/remote-vision-server'
import { currentChatModel } from './llm/chat-model-scope'
import {
  currentRemoteScreenTaskSession,
  screenTaskRequestSource
} from './actions/remote-screen-session'

export type { KvCacheType, PerformanceMode, SpeculativeDecodingMode }

export interface ContextWindowReport {
  tokens: number
  /** A remote model server answers chat, so the window is its, not this machine's engine's. */
  remote: boolean
  /** False when the remote server does not say; tokens is then the 1M budget. */
  reported: boolean
}

export interface LlmSettings {
  performanceMode?: PerformanceMode
  temperature?: number
  ctxSize?: number
  topP?: number
  topK?: number
  minP?: number
  repeatPenalty?: number
  maxTokens?: number
  maxToolCalls?: number
  reasoningBudget?: number
  /** Whether chat thinks before answering. Like reasoningBudget, it is the ACTIVE model's own value. */
  thinking?: boolean
  systemPrompt?: string
  // Launch-time (require a server respawn to take effect):
  kvCacheType?: KvCacheType // quantize the KV cache to cut memory (needs flash-attn)
  flashAttn?: boolean // FlashAttention: faster + lower memory; required for quantized KV
  gpuLayers?: number // -ngl: layers offloaded to the GPU. 99 = all. Used when gpuPlacement is 'manual'.
  gpuPlacement?: GpuPlacement // 'auto': no -ngl, llama-server's --fit places layers and MoE experts
  gpuOffload?: { layers: number; total: number } | null // read-only: what the running engine placed
  threads?: number // CPU threads for inference
  batchSize?: number // -b: prompt batch size
  speculativeDecoding?: SpeculativeDecodingMode
  speculativeDraftMax?: number // 0 = Auto, otherwise 1-16 draft tokens
  draftModel?: string // filename of an installed GGUF in the app's model directory
  gatewayMode?: GatewayMode // 'single' (one slot, as always) or 'team' (several slots, queued)
  gatewaySlots?: number // read-only: how many requests the engine serves at once
  gatewayClients?: number | null // team mode's "requests at once": null = Auto (the memory rule)
  gatewaySlotsMax?: number // read-only: the memory rule's safe maximum ("Auto")
  supportsMtp?: boolean // read-only capability of the selected GGUF
  compatibleDraftModels?: string[] // read-only filenames with the same tokenizer/vocabulary
  compatibleDflashModels?: string[] // read-only compatible DFlash companions
}

export interface LlmSettingsUpdateOptions {
  /** Remote sync applies the winning value without creating a new local op. */
  emitSync?: boolean
}

export interface ChatStreamResult extends StreamResult {
  /** The resolved request cap, included so callers never duplicate settings lookup. */
  maxTokens: number
}

export interface OptionDecision {
  choice: number
  confidence: number
  probabilities: number[]
}

const DECISION_LABELS = 'ABCDEFGHIJ'
// llama.cpp's top-probability list also contains punctuation and alternate
// token forms. Asking only for the option count can omit a valid A-J token and
// silently turn a full distribution into zeros. Keep this bounded, but large
// enough to retain every grammar-valid option before normalization.
const DECISION_PROBABILITY_SLOTS = 64

export function buildDecisionPrompt(
  context: string,
  question: string,
  options: readonly string[]
): string {
  if (options.length < 2 || options.length > DECISION_LABELS.length) {
    throw new Error('A decision needs between 2 and 10 options.')
  }
  return [
    `Context:\n${context}`,
    `Question: ${question}`,
    'Options:',
    ...options.map((option, index) => `(${DECISION_LABELS[index]}) ${option}`),
    'Answer: ('
  ].join('\n')
}

export function parseOptionDecision(raw: string, optionCount: number): OptionDecision {
  const data = JSON.parse(raw) as {
    completion_probabilities?: Array<{
      top_logprobs?: Array<{ token?: string; prob?: number }>
      top_probs?: Array<{ token?: string; prob?: number }>
    }>
  }
  const first = data.completion_probabilities?.[0]
  const top = first?.top_probs ?? first?.top_logprobs ?? []
  const probabilities = Array.from({ length: optionCount }, () => 0)
  for (const item of top) {
    const label = item.token?.trim()
    const index = label ? DECISION_LABELS.indexOf(label) : -1
    if (index >= 0 && index < optionCount && typeof item.prob === 'number') {
      probabilities[index] = item.prob
    }
  }
  const total = probabilities.reduce((sum, value) => sum + value, 0)
  if (!(total > 0)) throw new Error('The Decision model returned no option probabilities.')
  const normalized = probabilities.map((value) => value / total)
  const choice = normalized.reduce(
    (best, value, index) => (value > normalized[best]! ? index : best),
    0
  )
  return { choice, confidence: normalized[choice]!, probabilities: normalized }
}

export function buildDecisionRequest(
  prompt: string,
  optionCount: number,
  imageBase64?: string,
  mediaMarker?: string
): Record<string, unknown> {
  if (imageBase64 && !mediaMarker) {
    throw new Error('The local model server did not publish its media marker.')
  }
  const labels = DECISION_LABELS.slice(0, optionCount)
  return {
    prompt: imageBase64
      ? { prompt_string: `${mediaMarker}\n${prompt}`, multimodal_data: [imageBase64] }
      : prompt,
    n_predict: 1,
    n_probs: DECISION_PROBABILITY_SLOTS,
    post_sampling_probs: true,
    temperature: 1.3,
    top_k: 0,
    top_p: 1,
    min_p: 0,
    grammar: `root ::= [${labels}]`
  }
}

/** The caller's signal, joined with the running queue job's (set only for a preemptible
 *  background job), so a preempted job's model request stops with it. */
function withJobSignal(signal: AbortSignal | undefined): AbortSignal | undefined {
  const job = modalityQueue.currentSignal()
  if (!job) return signal
  return signal ? AbortSignal.any([signal, job]) : job
}

function withContextMetrics(
  result: StreamResult,
  messages: unknown[],
  options: { contextWindowTokens?: number; tools?: unknown[]; computeBackend?: string | null }
): StreamResult {
  const { contextWindowTokens, tools, computeBackend } = options
  return {
    ...result,
    metrics: {
      ...result.metrics,
      ...(computeBackend ? { computeBackend } : {}),
      ...(contextWindowTokens && contextWindowTokens > 0 ? { contextWindowTokens } : {}),
      ...(result.metrics?.promptTokens
        ? {}
        : { estimatedPromptTokens: Math.ceil(JSON.stringify({ messages, tools }).length / 4) })
    }
  }
}

export class LLMService {
  private readonly healthInvalidationListeners = new Set<() => void>()
  private server: ChildProcess | null = null
  // Off the contested 8080 (collides with other local dev servers) onto a
  // less-trafficked port so the model server reliably binds. OFFGRID_LLAMA_PORT gives a dev or test
  // instance its own preferred port, so it never reaps or races the installed app's engine on 8439;
  // a packaged app keeps 8439.
  private port = preferredPort(
    LLAMA_SERVER_PORT,
    process.env.OFFGRID_LLAMA_PORT,
    isPackagedHost(),
    onIsolatedProfile()
  )
  // Single-flight init guard: concurrent chat() calls (e.g. the capture
  // extractor firing rapidly) must share ONE spawn, not each launch a server.
  private initPromise: Promise<void> | null = null
  private launchGeneration = 0
  private initGeneration = 0
  private modelPath = ''
  private mmProjPath = '' // empty for text-only models (no vision projector)
  private unusableProjector = '' // the vision file last reported unusable, so the log says it once
  private runtimeModelOverride: { id: string; primary: string; mmproj: string | null } | null = null
  // The model's trained context window (from GGUF metadata), memoized per model path.
  // Reported to the settings UI; the selected launch context is never silently reduced.
  private modelMaxCtx: number | null = null
  private modelMaxCtxFor = ''
  private initialized = false
  private backendOutput = ''
  private backendModelPath = ''
  private backendPlacement: ReturnType<typeof parseNativeBackend>
  /** Layers the engine put on the GPU, from its load log ("offloaded N/M layers to GPU"). */
  private offloadedLayers: { gpu: number; total: number } | undefined
  /** When the current engine started loading, for the first-load notice. */
  private loadingSince: number | undefined
  private backendFallbackReason: string | undefined
  /** Why an earlier engine did not start, when the running one took over from it. */
  private engineTakeover: string | undefined
  private engineBuild: string | undefined
  /** The backend the ladder put first for the loaded model (OGAI-E: the plan a reply is reported against). */
  private plannedBackend: string | undefined
  // A model selection is durable as soon as the manager writes active-model.json, but
  // replacing llama-server while it is answering destroys the user's in-flight turn.
  // LLMService owns that process, so it also owns the handoff: admitted generations
  // finish on the process they started with, while generations arriving after a model
  // change wait until the pending reload has been applied.
  private activeGenerations = 0
  private modelReloadPending = false
  private readonly modelReloadWaiters: Array<() => void> = []
  // Paused during image generation: on Apple Silicon unified memory the LLM and
  // the image model can't both be resident. While paused we DON'T respawn the
  // server — capture keeps running but its LLM distillation is deferred until
  // generation finishes (and the LLM warms back up).
  private paused = false
  // User-tunable inference settings (persisted). Context window needs a server
  // respawn to take effect (it's a launch arg); temperature is per-request.
  private temperature = 0.7
  private ctxSize = DEFAULT_CTX_SIZE // modest default — context is a ceiling, not a fill-RAM target (KV cache is the bulk of memory). Raise it or use Extreme for more.
  // ONE local gemma server, but many callers (capture distill, day-plan, the
  // secretary, action extraction…). Concurrent requests contend and time out.
  // Serialize them so each gets the server to itself; the per-call timeout sits
  // INSIDE the lock, so it measures execution, not time spent waiting in line.
  private chatMutex = new Mutex()
  // Advanced sampling (LM Studio-style). undefined = let llama.cpp use its default.
  private topP: number | undefined
  private topK: number | undefined
  private minP: number | undefined
  private repeatPenalty: number | undefined
  // Auto by default: a reply runs until the model stops (EOS) or the window fills, instead of a
  // fixed 2048-token cap that truncated long answers regardless of the (large) context window.
  private maxTokens = MAX_TOKENS_AUTO
  private maxToolCalls = DEFAULT_MAX_TOOL_CALLS
  // Thinking budget: caps the tokens a reasoning model spends thinking before it answers.
  // Auto (0) = unrestricted. Applied per request; no reload needed.
  private reasoningBudget = REASONING_BUDGET_AUTO
  /** Thinking on/off from before choices were kept per model; undefined = never stored here. */
  private thinkingFallback: boolean | undefined = undefined
  /** Each model's own thinking choice, keyed by thinkingKey(). */
  private thinkingByModel: ModelThinkingMap = {}

  /** Which model a thinking choice belongs to: the remote model, or this engine's model file. */
  private thinkingKey(): string | null {
    const remote = this.activeRemoteTextModel()
    if (remote) return `remote:${remote.provider}:${remote.endpoint}:${remote.model}`
    this.resolveModel()
    return this.modelPath ? `local:${path.basename(this.modelPath)}` : null
  }

  /** The active model's thinking switch and budget (shared rule: its own choice, else the fallback). */
  private liveThinking(): { thinking?: boolean; budget: number } {
    return modelThinkingOf(this.thinkingByModel, this.thinkingKey(), {
      thinking: this.thinkingFallback,
      budget: this.reasoningBudget
    })
  }

  /** Record a thinking choice for the active model only. An unchanged value records nothing, so a
   *  model keeps following the fallback until someone chooses for it. */
  private setLiveThinking(patch: ModelThinking): void {
    const live = this.liveThinking()
    const changed =
      (patch.budget !== undefined && patch.budget !== live.budget) ||
      (patch.thinking !== undefined && patch.thinking !== live.thinking)
    if (!changed) return
    const key = this.thinkingKey()
    if (key) {
      this.thinkingByModel = withModelThinking(this.thinkingByModel, key, patch)
      return
    }
    if (patch.budget !== undefined) this.reasoningBudget = patch.budget
    if (patch.thinking !== undefined) this.thinkingFallback = patch.thinking
  }
  private systemPrompt = ''
  // Resource-usage preset. Governs model choice and default context/KV settings.
  private performanceMode: PerformanceMode = 'balanced'
  // Launch-time params (need a respawn). Defaults match prior hardcoded behavior.
  private kvCacheType: KvCacheType = 'f16'
  private flashAttn = false
  // Which mode-preset-governed fields (ctxSize/kvCacheType/flashAttn) the user has
  // explicitly pinned via a granular control. A mode preset only fills fields NOT in
  // this set, so choosing/reapplying a performance mode never clobbers an explicit KV
  // choice (the "q8_0 reverts to f16 on every restart" bug). Persisted alongside the
  // values so a plain restart keeps the pin.
  private readonly userExplicit = new Set<PresetField>()
  private gpuLayers = 99
  private gpuPlacement: GpuPlacement = 'auto'
  /** Layers the running engine put on the GPU, from its load log. */
  private gpuOffload: { layers: number; total: number } | null = null
  private threads: number | undefined
  private batchSize: number | undefined
  private speculativeDecoding: SpeculativeDecodingMode = 'off'
  private speculativeDraftMax = 0
  private draftModel = ''
  private gatewayModeSetting: GatewayMode = 'single'
  /** Team mode's manual "requests at once"; null = Auto. */
  private gatewayClientsSetting: number | null = null
  /** A headless launch's own gateway mode and "requests at once" (--gateway-mode, OFFGRID_GATEWAY_MODE
   *  ...): used for this run only, never saved over the person's settings. */
  private gatewayLaunchOverride: { mode?: GatewayMode; clients?: number | null } = {}
  /** Hears when the gateway mode in effect changes (the gateway keeps a Team server awake). */
  private gatewayModeListener: ((mode: GatewayMode) => void) | null = null
  /** The slots and pool the running (or next) team-mode launch was sized to. */
  private launchedSlotPlan: LlmSlotPlan | null = null
  /** The backend the last launch placed the model on, kept across restarts for slot sizing. */
  private lastPlacedBackend: string | undefined
  /** Set by the gateway: an eviction waits for its in-flight streams and admits no new ones. */
  private evictionGate: ((evict: () => Promise<void>) => Promise<void>) | null = null
  /** Set by the gateway: a settings relaunch lets in-flight team-mode streams finish first. */
  private relaunchGate: ((relaunch: () => Promise<void>) => Promise<void>) | null = null
  // Crash recovery: distinguish an intentional kill (stop/reload/settings respawn)
  // from an unexpected crash so we only auto-restart on real crashes.
  private intentionalStop = false
  // Timestamps of recent auto-restarts. A rolling 2-minute window caps recovery so
  // a server that keeps dying (e.g. memory pressure on a too-large model) can NOT
  // thrash-respawn a multi-GB process forever.
  private restartTimes: number[] = []
  private deviceFaultAt: number | null = null
  private recoveryPromise: Promise<void> | null = null
  private recoveryModel: { path: string; mmproj: string } | null = null
  private currentBackend: NativeBackend | undefined
  // Launch-setting restarts are serialized and last-wins. A slider drag or a fast
  // sequence of settings writes used to call stop()+init() once per change, so several
  // spawns raced and an EARLIER one could win and leave the engine running arguments the
  // user had already moved past. Each request takes the next id; a request whose id is no
  // longer the latest is superseded and never spawns, and at most one spawn is ever in
  // flight.
  private launchRestartRequest = 0
  private launchRestartQueue: Promise<void> = Promise.resolve()
  // Launch changes still waiting in, or running through, the queue above.
  private launchRestartsPending = 0
  // The settings the engine last launched with successfully, kept across a chain of queued launch
  // changes. A save that arrives mid-restart sees the engine stopped, so its own "before" is not a
  // working launch; a failure at the end of the chain restores this instead.
  private lastWorkingLaunch: { settings: LlmSettings; explicit: Set<PresetField> } | null = null
  // Last ~50 stderr lines from llama-server, so we can explain WHY it died on
  // load (unknown arch / OOM / OS-too-old) instead of a blank "Down".
  private stderrTail: string[] = []
  // When the starting llama-server last wrote anything; waitForReady gives up only on silence.
  private lastServerOutputAt = 0
  // Human, actionable reason the server failed to come up (null when healthy).
  private lastErrorMsg: string | null = null
  private get settingsFile(): string {
    return path.join(getModelsDir(), 'llm-settings.json')
  }

  /** Whether the persisted state (active model + user settings) has been read yet. */
  private loaded = false

  /** Read persisted state ONCE, on first use — never from the constructor.
   *
   *  `llm` is a module-level singleton, so it is constructed while index.ts's IMPORTS
   *  are still evaluating, which under ESM completes before index.ts's own body runs
   *  `unifyUserDataPath()` → `app.setPath('userData', …)`. Resolving paths at
   *  construction therefore reads the PRE-override profile: an OFFGRID_USER_DATA
   *  harness dir is ignored, and in production the canonical-dir migration ("My
   *  Memories" / "my-memories" → "Off Grid AI Desktop") has not happened yet, so the
   *  user's active model and saved settings are silently missed and replaced by
   *  defaults. Writes never had this bug — `persist()` goes through the settingsFile
   *  getter, which resolves late. This is exactly the hazard the activeModelFile /
   *  settingsFile getters were introduced to avoid; calling resolveModel() and reading
   *  the settings file from the constructor defeated them. */
  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    this.resolveModel()
    this.loadPersistedSettings()
  }

  private loadPersistedSettings(): void {
    try {
      const s = JSON.parse(fs.readFileSync(modelMetadataFile('llm-settings.json'), 'utf-8'))
      if (typeof s.temperature === 'number') this.temperature = s.temperature
      if (typeof s.ctxSize === 'number') this.ctxSize = s.ctxSize
      if (typeof s.topP === 'number') this.topP = s.topP
      if (typeof s.topK === 'number') this.topK = s.topK
      if (typeof s.minP === 'number') this.minP = s.minP
      if (typeof s.repeatPenalty === 'number') this.repeatPenalty = s.repeatPenalty
      if (typeof s.maxTokens === 'number') this.maxTokens = s.maxTokens
      if (typeof s.maxToolCalls === 'number')
        this.maxToolCalls = normalizeMaxToolCalls(s.maxToolCalls)
      if (typeof s.reasoningBudget === 'number') this.reasoningBudget = s.reasoningBudget
      if (typeof s.thinking === 'boolean') this.thinkingFallback = s.thinking
      if (s.thinkingByModel && typeof s.thinkingByModel === 'object')
        this.thinkingByModel = s.thinkingByModel as ModelThinkingMap
      if (typeof s.systemPrompt === 'string') this.systemPrompt = s.systemPrompt
      if (s.kvCacheType === 'f16' || s.kvCacheType === 'q8_0' || s.kvCacheType === 'q4_0')
        this.kvCacheType = s.kvCacheType
      if (typeof s.flashAttn === 'boolean') this.flashAttn = s.flashAttn
      if (typeof s.gpuLayers === 'number') this.gpuLayers = s.gpuLayers
      // Settings saved before GPU placement existed: a layer count other than "all" was the
      // person's own choice, so it stays manual. Everything else starts on Auto.
      if (s.gpuPlacement === 'auto' || s.gpuPlacement === 'manual')
        this.gpuPlacement = s.gpuPlacement
      else if (typeof s.gpuLayers === 'number' && s.gpuLayers !== 99) this.gpuPlacement = 'manual'
      if (typeof s.threads === 'number') this.threads = s.threads
      if (typeof s.batchSize === 'number') this.batchSize = s.batchSize
      if (
        s.speculativeDecoding === 'off' ||
        s.speculativeDecoding === 'ngram' ||
        s.speculativeDecoding === 'mtp' ||
        s.speculativeDecoding === 'draft' ||
        s.speculativeDecoding === 'dflash'
      )
        this.speculativeDecoding = s.speculativeDecoding
      if (typeof s.draftModel === 'string') this.draftModel = path.basename(s.draftModel)
      if (isGatewayMode(s.gatewayMode)) this.gatewayModeSetting = s.gatewayMode
      if (Number.isInteger(s.gatewayClients) && s.gatewayClients >= 1)
        this.gatewayClientsSetting = s.gatewayClients
      if (
        Number.isInteger(s.speculativeDraftMax) &&
        s.speculativeDraftMax >= 0 &&
        s.speculativeDraftMax <= 16
      )
        this.speculativeDraftMax = s.speculativeDraftMax
      if (
        s.performanceMode === 'conservative' ||
        s.performanceMode === 'balanced' ||
        s.performanceMode === 'extreme'
      )
        this.performanceMode = s.performanceMode
      // Restore which preset fields the user pinned, so a plain restart keeps an
      // explicit KV/ctx/flash-attn choice instead of letting the mode preset win.
      if (Array.isArray(s.userExplicit)) {
        for (const f of s.userExplicit)
          if (f === 'ctxSize' || f === 'kvCacheType' || f === 'flashAttn') this.userExplicit.add(f)
      }
    } catch {
      /* defaults */
    }
    // A speculative mode the active model cannot use stays saved: launchArgsFor leaves it out for
    // this model, and it applies again with a model that supports it.
  }

  /** Subscribe to process-lifecycle invalidations. This does not define health
   * status; setup.getChatHealth remains the one owner that resolves the current
   * process facts and live endpoint probe into a product status. */
  onHealthInvalidated(listener: () => void): () => void {
    this.healthInvalidationListeners.add(listener)
    return () => this.healthInvalidationListeners.delete(listener)
  }

  private invalidateHealth(): void {
    for (const listener of this.healthInvalidationListeners) {
      try {
        listener()
      } catch (error) {
        console.error('[LLMService] health listener failed:', error)
      }
    }
  }

  /** The current model's trained context window (GGUF `<arch>.context_length`), memoized per model
   *  path so we read the file's header at most once per model. null when it can't be determined
   *  (unreadable file / missing key). */
  private trainedContext(): number | null {
    if (this.modelMaxCtxFor !== this.modelPath) {
      this.modelMaxCtx = this.modelPath ? readGgufContextLength(this.modelPath, fs) : null
      this.modelMaxCtxFor = this.modelPath
    }
    return this.modelMaxCtx
  }

  /** The model's trained context window, or null if unknown — exposed so the UI can offer the
   *  slider up to the model's own maximum instead of a hardcoded cap. */
  modelMaxContext(): number | null {
    this.ensureLoaded()
    return this.trainedContext()
  }

  private supportsMtp(): boolean {
    return (
      !!this.modelPath &&
      isValidGgufFile(this.modelPath, fs) &&
      (readGgufMtpSupport(this.modelPath, fs) || !!this.mtpModelPath())
    )
  }

  /** True once settings were saved on this install; false on a fresh install. */
  hasPersistedSettings(): boolean {
    return fs.existsSync(this.settingsFile)
  }

  /** File name of the active local chat model, or '' when none is installed. */
  localModelFile(): string {
    if (!this.modelsExist()) return ''
    this.ensureLoaded()
    this.resolveModel()
    return this.modelPath ? path.basename(this.modelPath) : ''
  }

  /** On-disk size of the chat model with its projector and MTP companion, in GB. */
  localWeightsGb(): number {
    if (!this.modelsExist()) return 0
    this.ensureLoaded()
    this.resolveModel()
    const engine = this.engineModel()
    if (engine) return engineModelBytes(engine) / 1024 ** 3
    const files = [this.modelPath, this.mmProjPath, this.mtpModelPath()]
    const bytes = files.reduce((total, file) => {
      if (!file) return total
      try {
        return total + fs.statSync(file).size
      } catch {
        return total
      }
    }, 0)
    return bytes / 1024 ** 3
  }

  /** Whether the active local chat model is a mixture of experts (GGUF expert_count above 0). */
  localModelIsMoe(): boolean {
    if (!this.modelsExist()) return false
    this.ensureLoaded()
    this.resolveModel()
    return !!this.modelPath && readGgufExpertCount(this.modelPath, fs) > 0
  }

  /** Whether the active local chat model loads with a vision projector. */
  localModelHasProjector(): boolean {
    if (!this.modelsExist()) return false
    this.ensureLoaded()
    this.resolveModel()
    return !!this.mmProjPath
  }

  private mtpModelPath(): string | undefined {
    const companion = mtpHeadForPrimaryFile(path.basename(this.modelPath))
    if (!companion) return undefined
    const candidate = resolveModelReference(companion.name, [path.dirname(this.modelPath)])
    return readGgufMtpSupport(candidate, fs, undefined, companion.sizeBytes) ? candidate : undefined
  }

  private speculativeModelCapabilities(): {
    compatibleDraftModels: string[]
    compatibleDflashModels: string[]
  } {
    const selectedFile = path.basename(this.modelPath)
    const selectedEntry = (CATALOG as unknown as CatalogEntry[]).find(
      (entry) => primaryFileName(entry) === selectedFile
    )
    const dflash = selectedEntry ? dflashFileName(selectedEntry) : undefined
    const heads = new Set<string>(
      dflash && isValidGgufFile(resolveModelReference(dflash), fs) ? [dflash] : []
    )
    const drafts: string[] = []
    // Every other installed GGUF is judged by its own header: speculation needs the exact
    // vocabulary of the active model, and a draft head needs its hidden size too.
    const target = this.modelPath ? readGgufDraftIdentity(this.modelPath, fs) : null
    for (const name of target ? this.installedDraftCandidates() : []) {
      const fit = draftCompatibility(target, readGgufDraftIdentity(resolveModelReference(name), fs))
      if (fit === 'head') heads.add(name)
      else if (fit === 'model') drafts.push(name)
    }
    return { compatibleDraftModels: drafts, compatibleDflashModels: [...heads] }
  }

  /** Installed GGUFs that could draft for the active model: chat weights well under its size. */
  private installedDraftCandidates(): string[] {
    try {
      const dir = getModelsDir()
      const limit = fs.statSync(this.modelPath).size / 2
      return fs
        .readdirSync(dir)
        .filter(
          (name) =>
            /\.gguf$/i.test(name) &&
            name !== path.basename(this.modelPath) &&
            !isProjectorFileName(name) &&
            !isMtpFileName(name) &&
            !/embed|rerank/i.test(name) &&
            fs.statSync(path.join(dir, name)).size < limit
        )
    } catch {
      return []
    }
  }

  private speculativeModeSupported(mode: SpeculativeDecodingMode, draftModel: string): boolean {
    const capabilities = { ...this.speculativeModelCapabilities(), supportsMtp: this.supportsMtp() }
    if (
      speculativeOptions(capabilities).find((option) => option.value === mode)?.disabled !== false
    )
      return false
    if (mode !== 'draft' && mode !== 'dflash') return true
    const candidate = path.basename(draftModel)
    if (!candidate || candidate !== draftModel) return false
    return (
      mode === 'dflash' ? capabilities.compatibleDflashModels : capabilities.compatibleDraftModels
    ).includes(candidate)
  }

  /** The port llama-server is actually on. Usually LLAMA_SERVER_PORT, but prepareModelPort moves it
   *  to a free port when another app owns the preferred one — so consumers (the gateway upstream)
   *  must read this LIVE value, never the constant. */
  getPort(): number {
    return this.port
  }

  /** The running engine's process: a different one has started its counts again. */
  enginePid(): number | undefined {
    return this.server?.pid
  }

  /** The accelerator the RUNNING engine offloads to, or null when none is up (or when the
   *  platform ships no engine of ours to name). The UI renders this instead of assuming
   *  Metal, which is what made a Windows box claim a Metal GPU. */
  runtimeBackend(): RuntimeBackend {
    const engine = this.engineModel()
    const placement = this.initialized && !engine ? this.backendPlacement : undefined
    return {
      id: 'chat',
      model: this.backendModelPath,
      state:
        this.deviceFaultAt !== null
          ? 'error'
          : this.isReady()
            ? 'loaded'
            : this.isStarting()
              ? 'loading'
              : this.lastError()
                ? 'error'
                : 'stopped',
      backend: engine ? CHAT_ENGINE_NAMES[engine.format] : placement?.backend,
      device: placement?.device,
      detail: this.lastError() ?? this.backendFallbackReason,
      fallbackReason: this.backendFallbackReason,
      ...(this.engineTakeover ? { takeover: this.engineTakeover } : {}),
      ...(this.engineBuild ? { build: this.engineBuild } : {}),
      lastError: this.lastError() ?? undefined,
      ...(placement && this.offloadedLayers
        ? { gpuLayers: this.offloadedLayers.gpu, totalLayers: this.offloadedLayers.total }
        : {}),
      ...(this.isStarting() && this.loadingSince ? { loadingSince: this.loadingSince } : {})
    }
  }

  /** OGAI-E: the reply label, naming the plan when the engine ran somewhere else. */
  ranOnLabel(): string | null {
    return ranOnLabel(this.activeAccelerator(), this.plannedBackend)
  }

  activeAccelerator(): EngineAccelerator | null {
    if (!this.initialized) return null
    const backend = this.backendPlacement?.backend
    if (!backend) return null
    if (backend.includes('CUDA')) return 'CUDA'
    if (backend.includes('Vulkan')) return 'Vulkan'
    if (backend.includes('Metal')) return 'Metal'
    if (backend.includes('Intel NPU')) return 'Intel NPU'
    return backend === 'CPU' ? 'CPU' : null
  }

  getSettings(): LlmSettings {
    this.ensureLoaded()
    const speculativeCapabilities = this.speculativeModelCapabilities()
    const thinking = this.liveThinking()
    return {
      temperature: this.temperature,
      ctxSize: this.ctxSize,
      topP: this.topP,
      topK: this.topK,
      minP: this.minP,
      repeatPenalty: this.repeatPenalty,
      maxTokens: this.maxTokens,
      maxToolCalls: this.maxToolCalls,
      reasoningBudget: thinking.budget,
      ...(thinking.thinking === undefined ? {} : { thinking: thinking.thinking }),
      systemPrompt: this.systemPrompt,
      kvCacheType: this.kvCacheType,
      flashAttn: this.flashAttn,
      gpuLayers: this.gpuLayers,
      gpuPlacement: this.gpuPlacement,
      gpuOffload: this.initialized ? this.gpuOffload : null,
      threads: this.threads,
      batchSize: this.batchSize,
      speculativeDecoding: this.speculativeDecoding,
      speculativeDraftMax: this.speculativeDraftMax,
      draftModel: this.draftModel,
      gatewayMode: this.gatewayModeSetting,
      gatewaySlots: this.gatewaySlots(),
      gatewayClients: this.gatewayClientsSetting,
      gatewaySlotsMax: this.gatewaySlotsMax(),
      supportsMtp: this.supportsMtp(),
      ...speculativeCapabilities,
      performanceMode: this.performanceMode,
      // Report the selected context so the UI can show what's used, plus the
      // model's trained maximum so the UI can offer the slider up to it (not a hardcoded cap),
      // plus the accelerator the running engine chose so the UI never has to guess one.
      effectiveCtxSize: this.ctxSize,
      modelMaxCtx: this.trainedContext(),
      gpuAccelerator: this.activeAccelerator()
    } as LlmSettings & {
      effectiveCtxSize: number
      modelMaxCtx: number | null
      gpuAccelerator: EngineAccelerator | null
    }
  }

  /** The exact argv handed to `llama-server` for the current settings.
   *  Both `_doInit` and tests use the same `buildLaunchArgs` path. */
  launchArgs(): string[] {
    this.ensureLoaded()
    return this.launchArgsFor(this.ctxSize, this.placedGpuLayers())
  }

  /** The GPU layers a GPU launch asks for: 'auto' leaves placement to llama-server's --fit. */
  private placedGpuLayers(): number | 'auto' {
    return this.gpuPlacement === 'auto' ? 'auto' : this.gpuLayers
  }

  /** The device class of the engine at this path, for the shared fastest-settings table. */
  private speedDevice(serverPath?: string): SpeedDeviceClass {
    if (process.platform === 'darwin') return 'mac'
    const engineDir = serverPath ? path.basename(path.dirname(serverPath)) : ''
    if (engineDir.endsWith('-cpu')) return 'cpu'
    if (engineDir.endsWith('-cuda')) return 'cuda'
    if (engineDir) return 'vulkan'
    return this.lastPlacedBackend?.includes('CUDA') ? 'cuda' : 'vulkan'
  }

  /** GPU memory the model may use, in GB: the Metal working set on a Mac, the card's VRAM
   *  elsewhere, null when the engine did not report it. */
  private gpuMemoryGb(device: SpeedDeviceClass, serverPath?: string): number | null {
    if (device === 'mac') return (totalmem() / 1024 ** 3) * METAL_WORKING_SET_SHARE
    if (device === 'cpu') return null
    const backend = device === 'cuda' ? 'CUDA' : 'Vulkan'
    const listedMB = serverPath ? probedGpuMemoryMB(serverPath, backend) : null
    const totalMB = listedMB ?? (device === 'cuda' ? (cudaVramMB()?.totalMB ?? null) : null)
    return totalMB === null ? null : totalMB / 1024
  }

  /** Under Auto, an MoE whose experts will not fit the GPU gets a wide batch (see spillBatchSize). */
  private spillBatchFor(
    effectiveCtxSize: number,
    gpuLayers: number | 'auto',
    serverPath?: string
  ): number | null {
    if (gpuLayers !== 'auto' || !this.modelPath) return null
    if (readGgufExpertCount(this.modelPath, fs) <= 0) return null
    const device = this.speedDevice(serverPath)
    const gpuMemoryGb = this.gpuMemoryGb(device, serverPath)
    return spillBatchSize({
      device,
      gpuPlacement: 'auto',
      isMoe: true,
      fitsGpu:
        gpuMemoryGb === null
          ? null
          : modelFitsGpu({
              gpuMemoryGb,
              weightsGb: this.localWeightsGb(),
              ctxSize: effectiveCtxSize,
              kvCacheType: this.kvCacheType
            })
    })
  }

  /** Build argv for the selected context and GPU layers ('auto': llama-server places them).
   *  `cpuOnly`: no device at all (a GPU fault's fallback, or the person's CPU choice). */
  private launchArgsFor(
    effectiveCtxSize: number,
    gpuLayers: number | 'auto',
    serverPath?: string,
    cpuOnly = false
  ): string[] {
    const useSelectedModelSpeculation =
      this.runtimeModelOverride === null &&
      this.speculativeModeSupported(this.speculativeDecoding, this.draftModel)
    const useRuntimeMtp =
      this.runtimeModelOverride !== null && this.speculativeDecoding === 'mtp' && this.supportsMtp()
    const input: Parameters<typeof buildLaunchArgs>[0] = {
      modelPath: this.modelPath,
      mmProjPath: this.mmProjPath,
      port: this.port,
      effectiveCtxSize,
      gpuLayers,
      spillBatch: this.spillBatchFor(effectiveCtxSize, gpuLayers, serverPath),
      cpuOnly,
      flashAttn: this.flashAttn,
      flashAttnOff: !this.flashAttn && this.userExplicit.has('flashAttn'),
      kvCacheType: this.kvCacheType,
      // Unset, llama.cpp takes the host's physical cores; under a container CPU quota that
      // oversubscribes it and every thread is throttled, so plan from the quota instead.
      threads:
        this.threads ??
        (cpuQuota() === null ? undefined : Math.max(1, Math.floor(usableCpuCount() / 2))),
      batchSize: this.batchSize,
      speculativeDraftMax: this.speculativeDraftMax,
      speculativeDecoding: useSelectedModelSpeculation
        ? this.speculativeDecoding
        : useRuntimeMtp
          ? 'mtp'
          : 'off',
      draftHeadType: this.selectedDraftHeadType(),
      draftModelPath: useSelectedModelSpeculation
        ? this.draftModelPath()
        : useRuntimeMtp
          ? this.mtpModelPath()
          : undefined,
      imageMinTokens: this.imageMinTokensForModel(),
      reportModelPlacement: true,
      totalRamBytes: totalmem(),
      gatewayMode: this.effectiveGatewayMode(),
      ...(this.effectiveGatewayMode() === 'team'
        ? {
            ...this.slotLaunchInputs(),
            ...this.requestedSlotsInput()
          }
        : {})
    }
    if (this.effectiveGatewayMode() === 'team') {
      this.launchedSlotPlan = llmSlotPlan(slotInput(input))
      // Say when team mode changes the person's cache type, and why.
      if (this.launchedSlotPlan.kvNote) console.log(`[LLMService] ${this.launchedSlotPlan.kvNote}`)
    }
    return buildLaunchArgs(input)
  }

  /** Team mode's slot inputs: the platform, the memory free beside this model and its pool of the
   *  person's context, and the model's size. Read once per launch. */
  private slotLaunchInputs(): Partial<Parameters<typeof buildLaunchArgs>[0]> {
    const weightsMB = this.localWeightsGb() * 1024
    // The memory this engine may use counts its own model when it is loaded.
    const ownMB = this.initialized ? this.baseResidentMB() : 0
    const shape = {
      kvShape: readGgufKvShape(this.modelPath, fs) ?? undefined,
      architecture: this.modelArchitecture()
    }
    // localWeightsGb counts the projector and an MTP companion; a draft model sits beside them too.
    const draftMB =
      this.speculativeDecoding === 'draft' || this.speculativeDecoding === 'dflash'
        ? filesMB([this.draftModelPath()])
        : 0
    const common = {
      weightsMB: weightsMB + draftMB,
      mmprojMB: 0,
      recurrentSlotMB: 64,
      kvCacheTypeExplicit: this.userExplicit.has('kvCacheType'),
      ...shape
    }
    if (process.platform !== 'darwin' && this.lastPlacedBackend?.includes('CUDA')) {
      const vram = cudaVramMB()
      return {
        slotPlatform: 'cuda',
        ...common,
        ...(vram
          ? { slotTotalMemoryGb: vram.totalMB / 1024, slotFreeMemoryMB: vram.freeMB + ownMB }
          : {})
      }
    }
    const { availableMB, totalMB } = liveMemory()
    // Metal's recommended working set is about three quarters of unified memory.
    const usable =
      process.platform === 'darwin'
        ? Math.min(totalMB * 0.75, availableMB + ownMB)
        : availableMB + ownMB
    return {
      slotPlatform: process.platform === 'darwin' ? 'apple-unified' : 'other',
      ...common,
      slotFreeMemoryMB: Math.max(0, usable)
    }
  }

  /** The GGUF architecture of the selected model (Gemma keeps an f16 cache in team mode). */
  private modelArchitecture(): string | undefined {
    try {
      const fd = fs.openSync(this.modelPath, 'r')
      const buf = Buffer.alloc(64 * 1024)
      try {
        fs.readSync(fd, buf, 0, buf.length, 0)
      } finally {
        fs.closeSync(fd)
      }
      return parseGgufMetadata(buf).architecture
    } catch {
      return undefined
    }
  }

  /** Use this gateway mode and "requests at once" for this run without saving them (a headless
   *  launch's flags). A later settings change of either takes over from it. */
  setGatewayLaunchOverride(override: { mode?: GatewayMode; clients?: number | null }): void {
    const before = this.effectiveGatewayMode()
    this.gatewayLaunchOverride = { ...override }
    this.launchedSlotPlan = null
    if (this.effectiveGatewayMode() !== before)
      this.gatewayModeListener?.(this.effectiveGatewayMode())
  }

  /** Hear when the gateway mode in effect changes. */
  onGatewayModeChange(listener: ((mode: GatewayMode) => void) | null): void {
    this.gatewayModeListener = listener
  }

  private effectiveGatewayMode(): GatewayMode {
    return this.gatewayLaunchOverride.mode ?? this.gatewayModeSetting
  }

  /** The slot rule's requestedSlots for the "requests at once" in effect (none for Auto). */
  private requestedSlotsInput(): { requestedSlots?: number } {
    const clients = this.effectiveGatewayClients()
    return clients === null ? {} : { requestedSlots: clients }
  }

  private effectiveGatewayClients(): number | null {
    return this.gatewayLaunchOverride.clients !== undefined
      ? this.gatewayLaunchOverride.clients
      : this.gatewayClientsSetting
  }

  /** The "requests at once" in effect: a number, or null for Auto. */
  gatewayClients(): number | null {
    this.ensureLoaded()
    return this.effectiveGatewayClients()
  }

  /** Whether the gateway serves one person ('single', as always) or several clients ('team'). */
  gatewayMode(): GatewayMode {
    this.ensureLoaded()
    return this.effectiveGatewayMode()
  }

  /** How many requests the engine serves at once: its llama-server slot count. */
  gatewaySlots(): number {
    this.ensureLoaded()
    if (this.effectiveGatewayMode() !== 'team') return 1
    return this.launchedSlotPlan?.slots ?? this.unlaunchedSlotPlan().slots
  }

  /** The memory rule's safe maximum for team mode ("Auto"); 1 in single mode. */
  gatewaySlotsMax(): number {
    this.ensureLoaded()
    if (this.effectiveGatewayMode() !== 'team') return 1
    return this.launchedSlotPlan?.maxSlots ?? this.unlaunchedSlotPlan().maxSlots
  }

  /** Before a team-mode launch: the context rule alone sizes the slots. */
  private unlaunchedSlotPlan(): LlmSlotPlan {
    return llmSlotPlan({
      mode: 'team',
      ctxSize: this.ctxSize,
      speculativeDecoding: this.effectiveSpeculativeDecoding(),
      totalMemoryGb: totalmem() / 1024 ** 3,
      ...this.requestedSlotsInput()
    })
  }

  /** Team mode: the tokens the slots share (the unified KV pool). Undefined in single mode. */
  gatewayPoolTokens(): number | undefined {
    this.ensureLoaded()
    if (this.effectiveGatewayMode() !== 'team') return undefined
    return this.launchedSlotPlan?.poolCtx ?? this.ctxSize
  }

  /** The speculative mode the launch args actually carry (see launchArgsFor). */
  private effectiveSpeculativeDecoding(): SpeculativeDecodingMode {
    if (this.runtimeModelOverride !== null)
      return this.speculativeDecoding === 'mtp' && this.supportsMtp() ? 'mtp' : 'off'
    return this.speculativeModeSupported(this.speculativeDecoding, this.draftModel)
      ? this.speculativeDecoding
      : 'off'
  }

  /** The gateway makes an eviction wait for its in-flight streams (team mode). */
  setEvictionGate(gate: ((evict: () => Promise<void>) => Promise<void>) | null): void {
    this.evictionGate = gate
  }

  /** The gateway makes a relaunch for changed settings wait for its in-flight streams, up to a
   *  deadline (team mode; in single mode no stream holds the gate). */
  setRelaunchGate(gate: ((relaunch: () => Promise<void>) => Promise<void>) | null): void {
    this.relaunchGate = gate
  }

  /** The engine type of the chosen draft head, read from the file itself. */
  private selectedDraftHeadType(): 'draft-dflash' | 'draft-eagle3' | undefined {
    const file = this.speculativeDecoding === 'dflash' ? this.draftModelPath() : undefined
    const identity = file ? readGgufDraftIdentity(file, fs) : null
    return identity ? draftHeadType(identity.architecture) : undefined
  }

  private draftModelPath(): string | undefined {
    if (this.speculativeDecoding === 'mtp') {
      return this.mtpModelPath()
    }
    if (!this.speculativeModeSupported(this.speculativeDecoding, this.draftModel)) return undefined
    if (!this.draftModel || path.basename(this.draftModel) !== this.draftModel) return undefined
    const candidate = resolveModelReference(this.draftModel)
    return candidate !== this.modelPath && isValidGgufFile(candidate, fs) ? candidate : undefined
  }

  /** Grounding models (UI-TARS / Qwen-VL) need a floor on image tokens for
   *  accurate clicks; the weight filename carries enough for the grounder
   *  heuristic. Only meaningful when a vision projector is loaded. */
  private imageMinTokensForModel(): number | undefined {
    return this.mmProjPath && isGrounderModel(path.basename(this.modelPath)) ? 1024 : undefined
  }

  /** Persist settings to disk. Writes the public settings PLUS the internal
   *  `userExplicit` pin-set (which fields the user set granularly), so a plain restart
   *  restores the pins and a mode preset can't reclobber an explicit KV/ctx choice. */
  private persist(): void {
    requireModelStorage()
    fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true })
    const temporaryFile = `${this.settingsFile}.tmp-${process.pid}`
    try {
      fs.writeFileSync(
        temporaryFile,
        JSON.stringify({
          ...this.getSettings(),
          // The live thinking values are the active model's; the file keeps the fallback and each
          // model's own choice apart, so one model's choice never becomes another's.
          reasoningBudget: this.reasoningBudget,
          thinking: this.thinkingFallback,
          thinkingByModel: this.thinkingByModel,
          userExplicit: [...this.userExplicit]
        })
      )
      fs.renameSync(temporaryFile, this.settingsFile)
      settingsChanged()
    } catch (error) {
      try {
        fs.rmSync(temporaryFile, { force: true })
      } catch {
        /* keep the original error */
      }
      throw error
    }
  }

  /** Sampling params to merge into a request payload (only those the user set). */
  private samplingPayload(): Record<string, number> {
    return samplingPayload({
      topP: this.topP,
      topK: this.topK,
      minP: this.minP,
      repeatPenalty: this.repeatPenalty
    })
  }

  /** Read each image off disk and decode to base64 + mime (the one impure step of
   *  payload building). A file that can't be read is logged and skipped so a broken
   *  path never fails the whole request. */

  /** Update inference settings; respawns the server if any launch-time arg changed
   *  (context, KV-cache type, flash-attn, GPU layers, threads, batch). */
  async setSettings(s: LlmSettings, options: LlmSettingsUpdateOptions = {}): Promise<void> {
    if (
      s.speculativeDraftMax !== undefined &&
      (!Number.isInteger(s.speculativeDraftMax) ||
        s.speculativeDraftMax < 0 ||
        s.speculativeDraftMax > 16)
    ) {
      throw new Error('Draft token limit must be Auto (0) or a whole number from 1 to 16.')
    }
    this.ensureLoaded()
    this.resolveModel()
    const priorSettings = this.getSettings()
    const compatibleSettings = {
      ...s,
      ...speculativePatch(priorSettings, s)
    }
    const priorExplicit = new Set(this.userExplicit)
    // The thinking state exactly as it was, absent entries included: a failed save puts it back whole.
    const priorThinking = {
      byModel: this.thinkingByModel,
      fallback: this.thinkingFallback,
      budget: this.reasoningBudget
    }
    const before = options.emitSync === false ? undefined : priorSettings
    // Granular launch-time fields the user sets in THIS patch become pinned: a mode
    // preset (now or on a future restart / mode re-pick) must NOT clobber them. Pin
    // BEFORE applying the preset so an explicit q8_0 in the same patch survives.
    if (
      compatibleSettings.kvCacheType === 'f16' ||
      compatibleSettings.kvCacheType === 'q8_0' ||
      compatibleSettings.kvCacheType === 'q4_0'
    )
      this.userExplicit.add('kvCacheType')
    if (typeof compatibleSettings.flashAttn === 'boolean') this.userExplicit.add('flashAttn')
    if (typeof compatibleSettings.ctxSize === 'number') this.userExplicit.add('ctxSize')
    // A resource-usage mode change applies its preset by MERGING: it fills only the
    // preset fields the user has NOT pinned, so it can't wipe an explicit KV choice.
    // Always treated as a launch change.
    let modeChanged = false
    if (
      (compatibleSettings.performanceMode === 'conservative' ||
        compatibleSettings.performanceMode === 'balanced' ||
        compatibleSettings.performanceMode === 'extreme') &&
      compatibleSettings.performanceMode !== this.performanceMode
    ) {
      this.performanceMode = compatibleSettings.performanceMode
      const merged = applyModePreset(
        { ctxSize: this.ctxSize, kvCacheType: this.kvCacheType, flashAttn: this.flashAttn },
        compatibleSettings.performanceMode,
        this.userExplicit
      )
      this.ctxSize = merged.ctxSize
      this.kvCacheType = merged.kvCacheType
      this.flashAttn = merged.flashAttn
      modeChanged = true
    }
    // Launch-time args: changing any of these requires a server respawn.
    const launchChanged = launchArgsChanged(
      compatibleSettings,
      {
        ctxSize: this.ctxSize,
        kvCacheType: this.kvCacheType,
        flashAttn: this.flashAttn,
        gpuLayers: this.gpuLayers,
        gpuPlacement: this.gpuPlacement,
        threads: this.threads,
        batchSize: this.batchSize,
        speculativeDecoding: this.speculativeDecoding,
        speculativeDraftMax: this.speculativeDraftMax,
        draftModel: this.draftModel,
        gatewayMode: this.effectiveGatewayMode(),
        gatewayClients: this.effectiveGatewayClients()
      },
      modeChanged
    )
    if (typeof compatibleSettings.temperature === 'number')
      this.temperature = compatibleSettings.temperature
    if (typeof compatibleSettings.ctxSize === 'number') this.ctxSize = compatibleSettings.ctxSize
    if (typeof compatibleSettings.topP === 'number') this.topP = compatibleSettings.topP
    if (typeof compatibleSettings.topK === 'number') this.topK = compatibleSettings.topK
    if (typeof compatibleSettings.minP === 'number') this.minP = compatibleSettings.minP
    if (typeof compatibleSettings.repeatPenalty === 'number')
      this.repeatPenalty = compatibleSettings.repeatPenalty
    if (typeof compatibleSettings.maxTokens === 'number')
      this.maxTokens = compatibleSettings.maxTokens
    if (typeof compatibleSettings.maxToolCalls === 'number')
      this.maxToolCalls = normalizeMaxToolCalls(compatibleSettings.maxToolCalls)
    if (typeof compatibleSettings.reasoningBudget === 'number')
      this.setLiveThinking({ budget: compatibleSettings.reasoningBudget })
    if (typeof compatibleSettings.thinking === 'boolean')
      this.setLiveThinking({ thinking: compatibleSettings.thinking })
    if (typeof compatibleSettings.systemPrompt === 'string')
      this.systemPrompt = compatibleSettings.systemPrompt
    if (
      compatibleSettings.kvCacheType === 'f16' ||
      compatibleSettings.kvCacheType === 'q8_0' ||
      compatibleSettings.kvCacheType === 'q4_0'
    )
      this.kvCacheType = compatibleSettings.kvCacheType
    if (typeof compatibleSettings.flashAttn === 'boolean')
      this.flashAttn = compatibleSettings.flashAttn
    if (typeof compatibleSettings.gpuLayers === 'number')
      this.gpuLayers = compatibleSettings.gpuLayers
    if (compatibleSettings.gpuPlacement === 'auto' || compatibleSettings.gpuPlacement === 'manual')
      this.gpuPlacement = compatibleSettings.gpuPlacement
    if (typeof compatibleSettings.threads === 'number') this.threads = compatibleSettings.threads
    if (typeof compatibleSettings.batchSize === 'number')
      this.batchSize = compatibleSettings.batchSize
    if (
      compatibleSettings.speculativeDecoding === 'off' ||
      compatibleSettings.speculativeDecoding === 'ngram' ||
      compatibleSettings.speculativeDecoding === 'mtp' ||
      compatibleSettings.speculativeDecoding === 'draft' ||
      compatibleSettings.speculativeDecoding === 'dflash'
    )
      this.speculativeDecoding = compatibleSettings.speculativeDecoding
    if (typeof compatibleSettings.draftModel === 'string')
      this.draftModel = path.basename(compatibleSettings.draftModel)
    if (typeof compatibleSettings.speculativeDraftMax === 'number')
      this.speculativeDraftMax = compatibleSettings.speculativeDraftMax
    const modeBefore = this.effectiveGatewayMode()
    // A setting the person changes now takes over from a headless launch's flag for it.
    if (compatibleSettings.gatewayMode !== undefined) delete this.gatewayLaunchOverride.mode
    if (compatibleSettings.gatewayClients !== undefined) delete this.gatewayLaunchOverride.clients
    if (isGatewayMode(compatibleSettings.gatewayMode))
      this.gatewayModeSetting = compatibleSettings.gatewayMode
    // A manual "requests at once" (a whole number of 1 or more), or null for Auto. The memory
    // rule clamps it at launch.
    if (compatibleSettings.gatewayClients === null) this.gatewayClientsSetting = null
    else if (
      typeof compatibleSettings.gatewayClients === 'number' &&
      Number.isInteger(compatibleSettings.gatewayClients) &&
      compatibleSettings.gatewayClients >= 1
    )
      this.gatewayClientsSetting = compatibleSettings.gatewayClients
    // The next launch sizes the slots again (mode, context and cache type all change them).
    if (launchChanged) this.launchedSlotPlan = null
    if (this.effectiveGatewayMode() !== modeBefore)
      this.gatewayModeListener?.(this.effectiveGatewayMode())
    // Budgets live inside the active model's window: a remote server's, or this engine's.
    const budgets = budgetChange(
      {
        ctxSize: await this.contextWindow(),
        maxTokens: this.maxTokens,
        reasoningBudget: this.liveThinking().budget
      },
      {}
    )
    this.maxTokens = budgets.maxTokens ?? this.maxTokens
    if (budgets.reasoningBudget !== undefined)
      this.setLiveThinking({ budget: budgets.reasoningBudget })
    // Quantized KV cache requires FlashAttention — auto-enable it so the pair is valid.
    if (this.kvCacheType !== 'f16' && !this.flashAttn) this.flashAttn = true
    const restorePrior = (
      snapshot: { settings: LlmSettings; explicit: Set<PresetField> } = {
        settings: priorSettings,
        explicit: priorExplicit
      }
    ): void => {
      const priorSettings = snapshot.settings
      const priorExplicit = snapshot.explicit
      this.performanceMode = priorSettings.performanceMode ?? this.performanceMode
      this.temperature = priorSettings.temperature ?? this.temperature
      this.ctxSize = priorSettings.ctxSize ?? this.ctxSize
      this.topP = priorSettings.topP
      this.topK = priorSettings.topK
      this.minP = priorSettings.minP
      this.repeatPenalty = priorSettings.repeatPenalty
      this.maxTokens = priorSettings.maxTokens ?? this.maxTokens
      this.maxToolCalls = priorSettings.maxToolCalls ?? this.maxToolCalls
      if (priorSettings.reasoningBudget !== undefined)
        this.setLiveThinking({ budget: priorSettings.reasoningBudget })
      if (priorSettings.thinking !== undefined)
        this.setLiveThinking({ thinking: priorSettings.thinking })
      this.systemPrompt = priorSettings.systemPrompt ?? this.systemPrompt
      this.kvCacheType = priorSettings.kvCacheType ?? this.kvCacheType
      this.flashAttn = priorSettings.flashAttn ?? this.flashAttn
      this.gpuLayers = priorSettings.gpuLayers ?? this.gpuLayers
      this.gpuPlacement = priorSettings.gpuPlacement ?? this.gpuPlacement
      this.threads = priorSettings.threads
      this.batchSize = priorSettings.batchSize
      this.speculativeDecoding = priorSettings.speculativeDecoding ?? this.speculativeDecoding
      this.speculativeDraftMax = priorSettings.speculativeDraftMax ?? 0
      this.draftModel = priorSettings.draftModel ?? this.draftModel
      this.gatewayModeSetting = priorSettings.gatewayMode ?? this.gatewayModeSetting
      this.gatewayClientsSetting = priorSettings.gatewayClients ?? null
      this.userExplicit.clear()
      priorExplicit.forEach((field) => this.userExplicit.add(field))
    }
    try {
      this.persist()
    } catch (error) {
      restorePrior()
      this.thinkingByModel = priorThinking.byModel
      this.thinkingFallback = priorThinking.fallback
      this.reasoningBudget = priorThinking.budget
      throw error
    }
    if (before) {
      emitChangedLlmSettings(
        before as Record<string, unknown>,
        this.getSettings() as Record<string, unknown>
      )
    }
    // With no model on disk, or no engine up, there is nothing to relaunch: the saved settings
    // apply to the next launch, on first use. Starting one here would load a model nobody asked for.
    if (launchChanged && !this.paused && this.modelsExist() && this.engineUp()) {
      // A running model is only replaced once the new launch succeeds. If it fails, the
      // previous settings are restored and the previous model is relaunched - unless a newer
      // launch change is already queued, which then owns the engine and its settings.
      if (this.launchRestartsPending === 0) {
        this.lastWorkingLaunch = this.initialized
          ? { settings: priorSettings, explicit: priorExplicit }
          : null
      }
      // Held until this save's restart AND any recovery it triggers have settled, so a save that
      // arrives meanwhile joins the chain and keeps the working checkpoint instead of clearing it.
      this.launchRestartsPending += 1
      try {
        const restart = this.restartForLaunchChange()
        const request = this.launchRestartRequest
        try {
          await restart
        } catch (error) {
          const working = this.lastWorkingLaunch
          if (!working || request !== this.launchRestartRequest) throw error
          const attempted = this.getSettings()
          restorePrior(working)
          try {
            this.persist()
          } catch (persistError) {
            console.error('[llm] could not restore settings after a failed relaunch:', persistError)
          }
          if (before) {
            emitChangedLlmSettings(
              attempted as Record<string, unknown>,
              this.getSettings() as Record<string, unknown>
            )
          }
          // The relaunch is a queued restart too: one spawn at a time, and a newer save that
          // arrives during recovery runs after it rather than racing it.
          await this.restartForLaunchChange().catch((restartError: unknown) => {
            console.error('[llm] could not relaunch the previous model:', restartError)
          })
          throw error
        }
      } finally {
        this.launchRestartsPending -= 1
      }
    }
  }

  /** The engine owns restart policy: one spawn at a time, and the newest settings win. */
  private async restartForLaunchChange(): Promise<void> {
    const request = ++this.launchRestartRequest
    const run = this.launchRestartQueue.then(async () => {
      // A newer launch change is already queued and will spawn with the newest arguments,
      // so this one has nothing left to do.
      if (request !== this.launchRestartRequest) return
      // A successful spawn records the settings its arguments were built from as the working
      // launch (launchWithFallback), so a save made while this loads is never mistaken for it.
      const relaunch = async (): Promise<void> => {
        this.stop()
        await this.init()
      }
      // Team mode: streams in flight finish (up to a deadline) and none start meanwhile.
      await (this.relaunchGate ? this.relaunchGate(relaunch) : relaunch())
    })
    // The queue itself must never carry a rejection: a failed respawn is reported to the
    // caller that asked for it, and the next request still gets its turn.
    this.launchRestartQueue = run.catch(() => {})
    await run
  }

  /** The vision file's path, or '' when it is missing or incomplete: the model then loads text-only.
   *  Checked wherever the path is set, because status reads resolve the model again during a start. */
  private usableProjector(reference?: string | null): string {
    if (!reference) return ''
    const file = resolveModelReference(reference)
    if (this.validateGguf(file)) return file
    if (this.unusableProjector !== file) {
      this.unusableProjector = file
      console.warn(`[LLMService] vision file missing or incomplete; loading text-only: ${file}`)
    }
    return ''
  }

  // Resolve the active model's files. The Models screen writes active-model.json
  // ({ id, primary, mmproj }) after resolving a catalog entry; default to the
  // bundled Qwen3-VL vision model when nothing is selected yet.
  private resolveModel(): void {
    if (this.recoveryModel) {
      this.modelPath = this.recoveryModel.path
      this.mmProjPath = this.recoveryModel.mmproj
      return
    }
    if (this.runtimeModelOverride) {
      this.modelPath = resolveModelReference(this.runtimeModelOverride.primary)
      this.mmProjPath = this.usableProjector(this.runtimeModelOverride.mmproj)
      return
    }
    try {
      const cfg = JSON.parse(fs.readFileSync(modelMetadataFile('active-model.json'), 'utf-8'))
      if (cfg?.primary) {
        this.modelPath = resolveModelReference(cfg.primary)
        this.mmProjPath = this.usableProjector(cfg.mmproj)
        return
      }
    } catch {
      // no active selection yet
    }
    // No active selection yet. Point at a real catalog vision model so that IF
    // its files happen to be present we still load; otherwise modelsExist() is
    // false and setup ("Configure for me") downloads + activates a fitting model.
    // (The old default named a non-existent Qwen3-VL-4B and dead-ended fresh
    // installs at a 502 — never auto-resolvable. Keep this aligned with the catalog.)
    this.modelPath = resolveModelReference('gemma-4-E4B-it-Q4_K_M.gguf')
    this.mmProjPath = this.usableProjector('mmproj-gemma-4-E4B-it-F16.gguf')
  }

  private applyModelReload(): void {
    // The model another engine was holding is let go; it loads again if it is still the one chosen.
    engineChat.free().catch((error: unknown) => {
      console.error('[LLMService] the last model could not be freed:', error)
    })
    if (this.server) {
      this.intentionalStop = true // a model swap, not a crash
      this.server.kill()
      this.server = null
    }
    this.initialized = false
    this.restartTimes = [] // new model — start its crash budget fresh
    this.resolveModel()
    this.invalidateHealth()
  }

  /** Switch the active model without terminating a generation already using it. */
  reloadModel(): void {
    this.ensureLoaded()
    if (this.activeGenerations > 0) {
      this.modelReloadPending = true
      return
    }
    this.applyModelReload()
  }

  /** Load a Computer Use specialist without changing the saved Text model. */
  useRuntimeModel(model: { id: string; primary: string; mmproj: string | null }): void {
    this.ensureLoaded()
    this.runtimeModelOverride = { ...model }
    this.reloadModel()
  }

  /** Return the shared process to the Text model saved in active-model.json. */
  restoreSelectedModel(): void {
    this.runtimeModelOverride = null
    this.reloadModel()
  }

  /** A reply is being generated right now (background work can wait for the cores). */
  isGenerating(): boolean {
    return this.activeGenerations > 0
  }

  private async beginGeneration(): Promise<void> {
    if (this.modelReloadPending) {
      await new Promise<void>((resolve) => this.modelReloadWaiters.push(resolve))
    }
    this.activeGenerations++
  }

  private finishGeneration(): void {
    this.activeGenerations--
    if (this.activeGenerations !== 0 || !this.modelReloadPending) return

    this.modelReloadPending = false
    this.applyModelReload()
    for (const resolve of this.modelReloadWaiters.splice(0)) resolve()
  }

  // A model is "ready" once its PRIMARY weights are present. mmproj is optional —
  // it only adds image input; a vision model still runs text without it. (Gating
  // on mmproj wrongly kept "Setup Required" up for an activated vision model.)
  /** Whether the active chat model can read images (has a vision projector / mmproj). */
  /**
   * Whether the model text goes to reads images: a remote model when its server's model list
   * says so, a local one when its vision file is on disk. Screen frames go to a remote server
   * only when the person allowed screen images for it.
   */
  hasVision(input: 'attachments' | 'screen' = 'attachments'): boolean {
    const remote = this.activeRemoteTextModel() as
      | (RemoteTextModelConnection & {
          modelCatalog?: { id: string; inputModalities?: string[] }[]
          screenFramesAllowed?: boolean
        })
      | null
    if (remote && !isLocalModelServer(remote)) {
      if (input === 'screen' && remote.screenFramesAllowed !== true) return false
      return remoteTextVision(remote.modelCatalog?.find((model) => model.id === remote.model))
    }
    return this.localHasVision()
  }

  /** This machine's engine reads images: the loaded model's vision file is on disk. */
  localHasVision(): boolean {
    this.ensureLoaded()
    this.resolveModel()
    return !!this.mmProjPath && fs.existsSync(this.mmProjPath)
  }

  /** Refuse image-bearing work before starting or contacting llama-server when the
   *  active model has no projector. Callers may choose a text-only fallback before
   *  invoking chat; this remains the engine-boundary invariant that protects every
   *  explicit image entry point if selection changes between capability check and use. */
  private assertImageInputSupported(images: string[]): void {
    if (images.length > 0 && !this.localHasVision()) {
      throw new GenerationFailure(
        'rejected',
        'Active chat model does not support image input (no vision projector)'
      )
    }
  }

  modelsExist(): boolean {
    this.ensureLoaded()
    this.resolveModel()
    return fs.existsSync(this.modelPath)
  }

  getModelsDir(): string {
    return getModelsDir()
  }

  /** The active chat/vision model's id (catalog id if known, else the weight
   *  filename) and whether it has a vision projector — so the gateway's
   *  /v1/models can list the text model from disk even when the server hasn't
   *  loaded it yet (otherwise an idle/headless gateway reports no chat model).
   *  Returns null when no model is downloaded. */
  activeModelInfo(): { id: string; vision: boolean } | null {
    this.ensureLoaded()
    this.resolveModel()
    if (!fs.existsSync(this.modelPath)) return null
    let id = this.runtimeModelOverride?.id ?? path.basename(this.modelPath)
    try {
      if (!this.runtimeModelOverride) {
        const cfg = JSON.parse(fs.readFileSync(modelMetadataFile('active-model.json'), 'utf-8'))
        if (cfg?.id) id = cfg.id
      }
    } catch {
      /* fall back to the filename */
    }
    return { id, vision: !!this.mmProjPath && fs.existsSync(this.mmProjPath) }
  }

  /** Exact active artifacts for a model-family policy adapter. */
  activeModelArtifacts(): VisionModelArtifacts | null {
    this.ensureLoaded()
    this.resolveModel()
    if (!fs.existsSync(this.modelPath)) return null
    let id = this.runtimeModelOverride?.id ?? path.basename(this.modelPath)
    try {
      if (!this.runtimeModelOverride) {
        const cfg = JSON.parse(fs.readFileSync(modelMetadataFile('active-model.json'), 'utf-8'))
        if (cfg?.id) id = cfg.id
      }
    } catch {
      /* fall back to the filename */
    }
    const primaryFile = path.basename(this.modelPath)
    const projectorFile = this.mmProjPath ? path.basename(this.mmProjPath) : null
    return {
      id,
      primaryFile,
      projectorFile,
      availableFiles: [
        ...(fs.existsSync(this.modelPath) ? [primaryFile] : []),
        ...(this.mmProjPath && fs.existsSync(this.mmProjPath) && projectorFile
          ? [projectorFile]
          : [])
      ]
    }
  }

  /** Cheap integrity check: a real GGUF starts with the "GGUF" magic and is more
   *  than a few bytes. Catches truncated/corrupt downloads before we hand the file
   *  to llama-server (which would otherwise crash on load). Delegates to the shared
   *  models/gguf implementation (single source of truth with models-manager). */
  private validateGguf(p: string): boolean {
    return isValidGgufFile(p, fs)
  }

  async init(): Promise<void> {
    this.ensureLoaded()
    await prepareModelMemory('chat')
    if (this.paused) {
      // A chat/tool turn needs the LLM NOW, but it's paused for a resident image
      // server (unified memory can't hold both). Ask the image server to evict
      // on-demand — freeing its memory and flipping `paused` off via its eviction
      // hook — instead of making the caller wait out the ~60s idle timer. Then
      // clear the pause ourselves as a safety net so init NEVER silently no-ops
      // and leaves chat without a server (the bug this replaces).
      try {
        this.resumeFromPauseHook?.()
      } catch {
        /* ignore */
      }
      this.paused = false
    }
    const engine = this.engineModel()
    if (engine) {
      await engineChat.connect(engine)
      this.invalidateHealth()
      return
    }
    if (this.initialized) return
    // Coalesce concurrent inits into one spawn.
    if (this.initPromise !== null) {
      if (this.initGeneration === this.launchGeneration) return this.initPromise
      await this.initPromise.catch(() => {})
      return this.init()
    }
    this.initGeneration = this.launchGeneration
    const endLoad = reportModelLoadStart({ runtime: 'chat', model: this.modelPath })
    this.initPromise = this._doInit()
      .then(
        () =>
          endLoad(
            this.initialized ? { ok: true, backend: this.backendPlacement?.backend } : { ok: null }
          ),
        (error: unknown) => {
          // No model downloaded yet is the setup state, not a load failure.
          endLoad(
            this.modelsExist()
              ? {
                  ok: false,
                  errorCode: classifyLlamaError(this.stderrTail.join('\n'))?.code ?? 'load_failed'
                }
              : { ok: null }
          )
          throw error
        }
      )
      .finally(() => {
        this.initPromise = null
      })
    return this.initPromise
  }

  private async _doInit(): Promise<void> {
    if (this.initialized) return
    const generation = this.launchGeneration

    this.resolveModel()

    // Check if models exist
    if (!this.modelsExist()) {
      console.error(`[LLMService] Models not found. Please download them first.`)
      console.error(`[LLMService] Expected model: ${this.modelPath}`)
      console.error(`[LLMService] Expected mmproj: ${this.mmProjPath}`)
      throw new GenerationFailure('model_missing', 'No chat model yet.')
    }

    // Integrity check: a corrupt/truncated weights file would crash llama-server
    // on load. Fail with a clear message so the UI can prompt a re-download.
    if (!this.validateGguf(this.modelPath)) {
      console.error(
        `[LLMService] Model file failed GGUF validation (corrupt/truncated): ${this.modelPath}`
      )
      throw new GenerationFailure(
        'model_missing',
        'The model file looks corrupt or incomplete. Re-download it from the Models screen.'
      )
    }
    const activeArtifacts = this.activeModelArtifacts()
    const loadGatedAdapter = activeArtifacts ? loadGatedVisionModelAdapter(activeArtifacts) : null
    if (activeArtifacts && loadGatedAdapter) {
      // UI-Mate is a screenshot policy, not a text fallback. The exact paired
      // projector is mandatory at the engine boundary.
      loadGatedAdapter.assertCapabilities(activeArtifacts)
      if (!this.mmProjPath || !this.validateGguf(this.mmProjPath)) {
        throw new Error('The UI-Mate mmproj file is corrupt or incomplete. Re-download it.')
      }
    }

    // Bonsai's PQ2_0 packs ran only on PrismML's llama.cpp fork, which is retired. llama.cpp reads the PTQ1_0 packs.
    if (/^Ternary-Bonsai-2(?:\.\d+)?-\d+B-PQ2_0/i.test(path.basename(this.modelPath))) {
      throw new GenerationFailure(
        'model_missing',
        'This Bonsai file uses a retired format. Download Bonsai 2 again from the Models screen: the new file is smaller.'
      )
    }
    // Try CUDA on NVIDIA, Vulkan on other GPUs, then the CPU-only engine.
    // macOS has its own Metal engines, so the absent CUDA/Vulkan paths are skipped.
    const roots = binRoots()
    // An OGAI-E pack runs only on OGAI-E (its weight formats are OGAI-E's own); every other model keeps its ladder.
    const ogaiEPack = ogaiEPackDir(this.modelPath)
    const ogaiEServer = ogaiEPack ? ogaiEServerPath(roots, exe) : null
    const serverPaths: NativeStep[] = ogaiEPack
      ? ogaiEServer
        ? [{ path: ogaiEServer, backend: 'cpu', cpuOnly: true }]
        : []
      : await nativeLadder('llm', undefined, getBackendPreference('llm'))
    // OGAI-E: replies are reported against the plan before any demotion this session, so a backend that
    // failed earlier still shows as the plan ("Vulkan, planned CUDA") instead of dropping out silently.
    const plan = ogaiEPack
      ? serverPaths
      : await nativeLadder('llm', undefined, getBackendPreference('llm'), false)
    this.plannedBackend = plan[0] ? (plan[0].cpuOnly ? 'cpu' : plan[0].backend) : undefined
    this.backendFallbackReason =
      serverPaths[0]?.cpuOnly && this.recoveryModel && this.hasDeviceFault()
        ? 'The GPU stopped responding.'
        : undefined
    const candidates = ogaiEPack ? [] : await engineCandidates('llm')
    const firstGpu = candidates.find((candidate) => candidate.backend !== 'cpu')
    if (
      !ogaiEPack &&
      (serverPaths[0]?.cpuOnly || (firstGpu && serverPaths[0]?.path !== firstGpu.id))
    ) {
      const skipped = candidates.find(
        (candidate) => candidate.backend !== 'cpu' && !candidate.usable
      )
      if (skipped?.reason) this.backendFallbackReason = backendReasonText(skipped.reason)
    }
    if (!serverPaths.length) {
      if (ogaiEPack) {
        throw new GenerationFailure(
          'engine_missing',
          'This model is an OGAI-E pack and needs the OGAI-E engine, which is missing from this build.'
        )
      }
      throw new GenerationFailure(
        'engine_missing',
        `No chat engine is installed. Searched: ${roots.join(', ')}`
      )
    }

    console.log(`[LLMService] Model: ${this.modelPath}`)

    // Kill any lingering server before spawning (defends against a crashed or
    // orphaned instance still holding the port / RAM).
    if (this.server) {
      try {
        this.server.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      this.server = null
    }
    // Reap a true orphan from a crashed app (or our own process's replaceable child), but never
    // kill an engine owned by another live app/dev/capture instance. Adopting that engine would
    // serve stale settings; killing it would corrupt the first app's live session. In that case
    // prepareModelPort records an actionable conflict for System Health and aborts this startup.
    await this.prepareModelPort()

    if (generation !== this.launchGeneration) return
    if (await this.launchWithFallback(serverPaths, generation)) return
    if (generation !== this.launchGeneration) return
    this.lastErrorMsg =
      classifyLlamaError(this.stderrTail.join('\n'))?.reason ??
      this.lastErrorMsg ??
      'All model engines failed to load the model.'
    this.invalidateHealth()
    throw new GenerationFailure('engine_start_failed', this.lastErrorMsg)
  }

  /** Try all accelerated engines before CPU at the selected context. */
  private async launchWithFallback(
    serverPaths: Awaited<ReturnType<typeof nativeLadder>>,
    generation = this.launchGeneration
  ): Promise<boolean> {
    let failed: string | undefined
    this.engineTakeover = undefined
    for (const { path: serverPath, cpuOnly, backend: ladderBackend } of serverPaths) {
      if (generation !== this.launchGeneration) return false
      this.currentBackend = cpuOnly ? 'cpu' : ladderBackend
      const engineDir = path.basename(path.dirname(serverPath))
      // The ladder ranks engines by what they were built for; this probe asks the engine itself.
      const backend = engineDir.endsWith('-cuda') ? 'CUDA' : engineDir === 'llama' ? 'Vulkan' : null
      if (!cpuOnly && (process.platform === 'win32' || process.platform === 'linux') && backend) {
        if (this.placedGpuLayers() === 0) continue
        if (!(await gpuDeviceAvailable(serverPath, backend, process.platform))) {
          this.backendFallbackReason = `${backend} did not report a usable device. Another engine was selected.`
          failed = this.backendFallbackReason
          console.warn(
            `[LLMService] no usable ${backend} device for ${serverPath}; trying next engine`
          )
          continue
        }
      }
      // Read after the device probe's wait, with no await before the launch arguments, so a save made
      // during the probe cannot leave the checkpoint and the arguments describing different launches.
      const attempts = loadAttempts(this.ctxSize, cpuOnly ? 0 : this.placedGpuLayers()).slice(0, 1)
      for (let a = 0; a < attempts.length; a++) {
        if (generation !== this.launchGeneration) return false
        const at = attempts[a]
        if (!at) continue
        if (a > 0) {
          console.warn(`[LLMService] out of memory — retrying load at ${at.reason}`)
        }
        // MTP drafts follow the shared, cited default (llama.cpp's own 3; docs/fastest-settings-sources.md).
        const args = this.launchArgsFor(at.ctxSize, at.gpuLayers, serverPath, cpuOnly)
        // Captured in the same step as the arguments: a save can land during init's earlier awaits,
        // so only this matches what actually ran. A successful spawn makes it the working launch.
        const launchedWith = { settings: this.getSettings(), explicit: new Set(this.userExplicit) }
        if (await this.launchServer(serverPath, args)) {
          // Loading on the NPU compiled the model into OpenVINO's cache: later NPU requests start from it.
          if (!cpuOnly && ladderBackend === 'intel-npu') this.recordNpuCompiled()
          this.lastWorkingLaunch = launchedWith
          this.engineTakeover = failed
          if (a > 0) {
            console.warn(`[LLMService] model loaded via fallback: ${at.reason}`)
          }
          return true
        }
        if (generation !== this.launchGeneration) return false
        const failure = classifyLlamaError(this.stderrTail.join('\n'))
        this.backendFallbackReason =
          failure?.reason ?? 'The previous engine could not load the model.'
        if (failure?.code === 'speculation_unsupported' && !this.recoveryModel) {
          console.warn(
            `[LLMService] ${failure.reason} Retrying the selected model with speculative decoding off.`
          )
          this.speculativeDecoding = 'off'
          try {
            this.persist()
          } catch (error) {
            console.error('[LLMService] could not save the corrected speculative setting:', error)
          }
          await this.prepareModelPort()
          if (generation !== this.launchGeneration) return false
          const retryArgs = this.launchArgsFor(
            this.ctxSize,
            cpuOnly ? 0 : this.placedGpuLayers(),
            serverPath,
            cpuOnly
          )
          const retriedWith = { settings: this.getSettings(), explicit: new Set(this.userExplicit) }
          if (await this.launchServer(serverPath, retryArgs)) {
            this.lastWorkingLaunch = retriedWith
            this.engineTakeover = failed
            return true
          }
        }
        failed = failure?.reason ?? 'The previous engine could not load the model.'
        // launchServer already tore its process down; free the port before any retry.
        await this.prepareModelPort()
        // Try CPU only for a memory failure; other failures move to the next engine.
        if (classifyLlamaError(this.stderrTail.join('\n'))?.code !== 'out_of_memory') break
      }
    }
    return false
  }

  /** Spawn ONE llama-server binary and wait until the model is loaded. Returns
   *  true when it's ready, false when it fails to start — so _doInit can fall
   *  through to the next engine (Windows Vulkan -> CPU). A failed process is torn
   *  down with its close handler neutralized so it can't trigger a crash-restart. */
  private async launchServer(serverPath: string, args: string[]): Promise<boolean> {
    const binDir = path.dirname(serverPath)
    console.log(`[LLMService] Starting llama-server from ${serverPath}`)
    // Strip macOS quarantine attributes on production builds (downloaded DMGs get quarantined)
    if (isPackaged() && process.platform === 'darwin') {
      try {
        execSync(`xattr -cr "${binDir}"`, { stdio: 'ignore' })
        execSync(`chmod +x "${serverPath}"`, { stdio: 'ignore' })
        console.log('[LLMService] Cleared quarantine attributes from bin directory')
      } catch (e) {
        console.warn('[LLMService] Could not clear quarantine attributes:', e)
      }
    }

    let proc: ChildProcess
    try {
      proc = spawn(serverPath, args, {
        env: {
          ...process.env,
          // Platform env (dylib rpath, Windows DLL PATH, the Vulkan bf16 opt-out)
          // is composed in one pure place so each OS's variables are asserted by
          // test rather than inferred from the host running them.
          ...engineSpawnEnv({
            platform: process.platform,
            binDir,
            currentEnv: process.env,
            compiledCacheDir: npuCacheDir()
          })
        }
      })
    } catch (e) {
      console.error(`[LLMService] failed to spawn ${serverPath}:`, e)
      return false
    }
    // Stop intent belongs to the process generation that was killed. A replacement
    // child must start clean, otherwise its later genuine crash is misclassified as
    // deliberate and auto-recovery is skipped.
    this.intentionalStop = false
    this.server = proc
    this.backendOutput = ''
    this.backendModelPath = this.modelPath
    this.backendPlacement = undefined
    this.offloadedLayers = undefined
    this.loadingSince = Date.now()
    this.stderrTail = []
    this.lastServerOutputAt = Date.now()
    this.invalidateHealth()
    let abandoned = false // set when we give up on this proc so its close handler is inert
    // True until waitForReady() confirms THIS engine. A close while probing is a failed
    // LAUNCH, which launchWithFallback is already walking past - see crash-policy.ts.
    // `abandoned` alone cannot cover it: a fast-failing engine closes before
    // waitForReady's catch can set that flag, so the close ran the crash path.
    let probing = true

    // A spawn/load error (e.g. a missing Vulkan loader on Windows) surfaces here;
    // swallow it (waitForReady will fail and we fall back) so it isn't unhandled.
    proc.on('error', (e) => {
      console.error(`[LLMService] llama-server process error:`, e)
    })

    proc.stdout?.on('data', () => {
      this.lastServerOutputAt = Date.now()
    })
    proc.stderr?.on('data', (data) => {
      this.lastServerOutputAt = Date.now()
      const text = String(data)
      // Verbosity 4 also emits request traces. Read and log it only during model
      // load so user prompts cannot enter the app log or its diagnostic tail.
      if (this.server !== proc) return
      if (!probing) {
        if (GPU_FAULT_PATTERN.test(text)) {
          this.lastErrorMsg = 'The GPU stopped responding.'
          this.deviceFaultAt = Date.now()
          this.invalidateHealth()
        }
        return
      }
      console.log(`[llama-server] ${text}`)
      this.backendOutput = (this.backendOutput + text).slice(-65536)
      // Keep a rolling tail so we can classify a load failure after it exits.
      for (const line of text.split(/\r?\n/)) if (line.trim()) this.stderrTail.push(line)
      if (this.stderrTail.length > 50) this.stderrTail = this.stderrTail.slice(-50)
    })

    proc.on('close', (code, signal) => {
      console.log(`[llama-server] exited with code ${code} signal ${signal}`)
      // A missing DLL ends the process before it can print anything; name it for the classifier.
      if (windowsDllMissingExit(code)) this.stderrTail.push('STATUS_DLL_NOT_FOUND (0xC0000135)')
      // Ignore the close of a PROCESS WE'VE ALREADY REPLACED (restart/reload) or
      // one we deliberately abandoned during engine fallback.
      if (this.server !== proc || abandoned) return
      const wasIntentional = this.intentionalStop
      this.intentionalStop = false
      this.server = null
      this.initialized = false
      // If it died on its own (not our stop/swap), translate the stderr into a
      // human reason so the Health panel can say WHY instead of a blank "Down".
      const deliberateClose = wasIntentional
      if (!deliberateClose && !this.paused) {
        const failure = classifyLlamaError(this.stderrTail.join('\n'))
        this.backendFallbackReason =
          failure?.reason ?? 'The previous engine could not load the model.'
        // Health shows an engine with no error as simply not loaded, so an unexpected exit
        // always leaves a reason.
        this.lastErrorMsg = failure?.reason ?? 'The chat model stopped unexpectedly.'
        if (failure) {
          console.error(
            `[LLMService] llama-server load failure (${failure.code}): ${failure.reason}`
          )
        }
        // A healthy engine died. A failed launch is the load's failure, reported there.
        if (!probing) {
          reportLlamaServerCrash({
            model: this.backendModelPath || this.modelPath,
            backend: this.backendPlacement?.backend,
            exitCode: code,
            classified: failure?.code ?? null
          })
        }
      }
      this.invalidateHealth()
      // Recover unexpected exits of a previously healthy engine, including OS kills.
      // App stops and memory pauses stay stopped; launch failures use the engine ladder.
      if (
        this.deviceFaultAt === null &&
        shouldAutoRecover({ probing, wasIntentional, paused: this.paused, signal })
      ) {
        void this.handleCrash(code ?? -1).catch((error) => {
          console.error('[LLMService] automatic recovery failed:', error)
        })
      }
    })

    try {
      // No total deadline: a large model loads for as long as llama-server keeps
      // printing progress. Only a crash or a silent, stuck server moves to the next engine.
      await this.waitForReady(modelStartupQuietLimit(path.basename(binDir)))
      if (this.server !== proc) throw new GenerationFailure('cancelled', 'Model load was cancelled')
      // Confirmed healthy: from here a close IS a crash worth recovering from.
      probing = false
      this.stderrTail = []
      console.log('[LLMService] Vision server ready!')
      const engineDir = path.basename(binDir)
      this.engineBuild = engineBuild(serverPath)
      this.backendPlacement = parseNativeBackend(this.backendOutput)
      this.gpuOffload = offloadedLayerShare(this.backendOutput)
      const layers = [
        ...this.backendOutput.matchAll(/\boffloaded\s+(\d+)\/(\d+)\s+layers to GPU\b/gi)
      ].at(-1)
      this.offloadedLayers = layers
        ? { gpu: Number(layers[1]), total: Number(layers[2]) }
        : undefined
      this.loadingSince = undefined
      this.lastPlacedBackend = this.backendPlacement?.backend ?? this.lastPlacedBackend
      console.log(
        `[LLMService] model ready: engine=${engineDir}, backend=${this.backendPlacement?.backend ?? 'unconfirmed'}`
      )
      this.initialized = true
      this.deviceFaultAt = null
      this.lastErrorMsg = null // healthy again — clear any prior failure reason
      this.invalidateHealth()
      return true
    } catch (e) {
      console.error(`[LLMService] engine at ${binDir} failed to start:`, e)
      // Tear down WITHOUT going through stop() (which sets intentionalStop and
      // would suppress crash-recovery for the NEXT engine). Neutralize this
      // proc's close handler so the fallback isn't misread as a crash.
      abandoned = true
      try {
        proc.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      if (this.server === proc) {
        this.server = null
        this.initialized = false
      }
      this.invalidateHealth()
      return false
    }
  }

  /** Guard shared by every generation entry point: reject while paused, lazily
   *  init, and fail loudly if init didn't take. Single source of truth so the
   *  three chat methods don't each re-implement it. */
  private async ensureReady(): Promise<void> {
    await waitForEngineResumeHealth()
    if (this.recoveryPromise) await this.recoveryPromise
    if (this.hasDeviceFault()) {
      throw new ModelServerError('device_fault', 'The GPU stopped responding while answering.')
    }
    await prepareModelMemory('chat')
    if (this.paused)
      throw new GenerationFailure('busy', 'LLM paused during image generation — deferred')
    if (!this.isReady()) {
      await this.init()
      if (!this.isReady())
        throw new GenerationFailure('engine_unavailable', 'LLM Service not ready')
    }
  }

  // Inspect a llama-server still holding our port. The shared cross-platform owner check reaps
  // only our replaceable child or a true orphan; another live app's child is returned as a
  // conflict. Command matching also ensures an unrelated app on the port is never killed.
  private reapOrphansOnPort(port: number): PortReapResult {
    return reapOrphanProcessesOnPort(port, (c) => /llama-server/i.test(c), 'llama-server')
  }

  private async prepareModelPort(): Promise<void> {
    // Reap only a TRUE orphan of OURS (a crashed prior instance's llama-server) — that reclaims the
    // port for reuse. Any other holder is left running.
    const ownership = this.reapOrphansOnPort(this.port)
    if (ownership.killed > 0) {
      // Let the OS release our reaped orphan's socket before we probe/bind it.
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    // If the port is now free (nothing held it, or we reclaimed our own orphan) keep it. Otherwise
    // it's held by SOMETHING we must not kill — another live Off Grid AI engine, LM Studio, or any
    // unrelated app — so don't fight it or dead-end: scan upward for the next free port and move
    // there. The gateway proxies to llm.getPort() (live) and the app talks to this.port directly, so
    // both follow. (Keying on "is the port free?" rather than "is the holder a live llama?" is what
    // lets a NON-llama blocker trigger the fallback too, instead of failing to bind.)
    if (await isPortFree(this.port)) {
      return
    }
    const free = await pickFreePort(this.port, (p) => isPortFree(p))
    if (free === null) {
      this.lastErrorMsg = modelPortConflictReason(this.port)
      console.error(`[LLMService] ${this.lastErrorMsg}`)
      this.invalidateHealth()
      throw new GenerationFailure('engine_start_failed', this.lastErrorMsg)
    }
    console.warn(
      `[LLMService] port ${this.port} is held by another process — falling back to free port ${free}`
    )
    this.port = free
    this.lastErrorMsg = null
  }

  /** Auto-recover from an unexpected llama-server crash without changing saved settings. */
  private async handleCrash(code: number): Promise<void> {
    // Rolling 2-minute window: if it has already died 3× recently, STOP recovering.
    // Prevents thrash-respawning a multi-GB process when the model is too heavy for
    // the machine (memory-pressure kills). Surface it; the user can pick a smaller
    // model / Conservative mode or hit Health → Restart.
    const generation = this.launchGeneration
    const now = Date.now()
    this.restartTimes = this.restartTimes.filter((t) => now - t < 120_000)
    if (this.restartTimes.length >= 3) {
      console.error(
        `[LLMService] llama-server died ${this.restartTimes.length + 1}× in 2min (last code ${code}); NOT auto-restarting — likely memory pressure. Pick a smaller model or Conservative mode.`
      )
      this.lastErrorMsg =
        'Model server stopped repeatedly. Automatic restart limit reached. Check GPU memory and use Restart after fixing the cause.'
      this.invalidateHealth()
      return
    }
    this.restartTimes.push(now)
    await new Promise((r) => setTimeout(r, 1000 * this.restartTimes.length))
    if (this.paused || this.intentionalStop || generation !== this.launchGeneration || this.server)
      return
    console.log(`[LLMService] auto-restarting llama-server (attempt ${this.restartTimes.length})`)
    try {
      await this.init()
    } catch (error) {
      console.error('[LLMService] recovery startup failed:', error)
      if (generation === this.launchGeneration && !(this.server as ChildProcess | null))
        await this.handleCrash(code)
    }
  }

  // Ready = the model is actually LOADED, not merely that the server answers.
  // /health can report OK before the weights finish loading, and an orphan server
  // on this port would answer /health while serving NO model — which surfaced as
  // a 200 server with an empty /v1/models. So we additionally require /v1/models
  // to list a model before declaring ready, and we bail immediately if the server
  // process exits (a model that fails to load takes the process down with it).
  /** Which thinking controls the LOADED model understands. Resolved once per load from the
   *  template llama-server publishes at /props; 'enable-thinking' until then, which is the
   *  behaviour every model got before this was resolved at all. */
  private thinkingDialect: ThinkingDialect = 'enable-thinking'
  /** The loaded model's thinking dialect, for requests the gateway forwards. */
  get currentThinkingDialect(): ThinkingDialect {
    const engine = this.engineModel()
    return (engine && engineConnection(engine).thinkingDialect) || this.thinkingDialect
  }
  private mediaMarker: string | null = null

  /** Read the loaded model's properties and remember its request dialects.
   *  Best-effort: a server that will not answer /props keeps the safe default rather than
   *  retaining values from the model that was loaded before it. */
  private async resolveServerProperties(): Promise<void> {
    this.thinkingDialect = 'enable-thinking'
    this.mediaMarker = null
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/props`)
      if (!res.ok) return
      const body = (await res.json()) as { chat_template?: string; media_marker?: unknown }
      this.thinkingDialect = detectThinkingDialect(body.chat_template)
      this.mediaMarker =
        typeof body.media_marker === 'string' && body.media_marker.length > 0
          ? body.media_marker
          : null
      console.log(`[LLMService] thinking dialect: ${this.thinkingDialect}`)
    } catch (e) {
      console.warn('[LLMService] could not read /props:', e)
    }
  }

  private async waitForReady(quietLimit = modelStartupQuietLimit('llama')): Promise<void> {
    let healthOk = false
    while (!startupStalled(Date.now(), this.lastServerOutputAt, quietLimit)) {
      // The server died during startup (e.g. model load failure) — stop waiting.
      if (!this.server)
        throw new GenerationFailure(
          'engine_start_failed',
          'llama-server exited during startup — model failed to load'
        )
      try {
        if (!healthOk) {
          const res = await fetch(`http://127.0.0.1:${this.port}/health`)
          healthOk = res.ok
        }
        if (healthOk) {
          const res = await fetch(`http://127.0.0.1:${this.port}/v1/models`)
          if (res.ok) {
            const body = await res.json().catch(() => null)
            if (Array.isArray(body?.data) && body.data.length > 0) {
              await this.resolveServerProperties()
              return
            }
          }
        }
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500)) // NOSONAR: wait between sequential startup probes.
    }
    throw new GenerationFailure(
      'engine_crashed',
      'Server stopped responding while loading the model'
    )
  }

  // Use Node http module instead of fetch to avoid undici's headersTimeout (300s)
  // which kills long-running LLM requests before they can respond. Delegates to the
  // electron-free postCompletionOnce so the fresh-connection contract lives in one place
  // (see llm/http-post.ts) and is integration-tested against a real socket-closing server.
  // A background job's request also stops when speech or a chat turn preempts that job
  // (`modalityQueue.currentSignal`), which frees the model for them within ~1.6 s.
  private httpPost(
    body: string,
    timeoutMs: number | undefined,
    signal?: AbortSignal
  ): Promise<string> {
    return postCompletionOnce(this.port, body, timeoutMs, withJobSignal(signal))
  }

  /** Score one typed decision with the resident Decision model. The raw completion
   * endpoint preserves the model's trained answer-slot prompt and returns the
   * grammar-restricted option distribution without free-text generation. */
  async decideOptions(
    context: string,
    question: string,
    options: readonly string[],
    signal?: AbortSignal,
    screenshotPath?: string
  ): Promise<OptionDecision> {
    const prompt = buildDecisionPrompt(context, question, options)
    return recordAIRequest(
      {
        modality: 'text',
        source: screenTaskRequestSource('Decision model swap', 'decider'),
        request: { context, question, options },
        signal
      },
      async (log) => {
        await this.beginGeneration()
        try {
          this.assertImageInputSupported(screenshotPath ? [screenshotPath] : [])
          await this.ensureReady()
          return await this.chatMutex.runExclusive(async () => {
            const image = screenshotPath ? readImages([screenshotPath])[0] : undefined
            if (screenshotPath && !image) {
              throw new Error('The Decision model screenshot could not be read.')
            }
            const body = JSON.stringify(
              buildDecisionRequest(
                prompt,
                options.length,
                image?.base64,
                this.mediaMarker ?? undefined
              )
            )
            log.useRuntime(this.runtimeBackend())
            const raw = await postCompletionOnce(this.port, body, undefined, signal, '/completion')
            log.update({
              model: this.modelPath,
              backend: this.activeAccelerator(),
              effectiveRequest: JSON.parse(body),
              response: JSON.parse(raw)
            })
            return parseOptionDecision(raw, options.length)
          })
        } finally {
          this.finishGeneration()
        }
      }
    )
  }

  /** Which text model answers now: a remote server's model, or the local file. */
  textModelKey(): string {
    const remote = this.activeRemoteTextModel()
    return remote ? `remote:${remote.model}` : `local:${this.localModelFile()}`
  }

  /** Resolve the selected text model once at request admission. Every text
   * method uses this seam, so no caller needs local/remote branches. */
  private activeRemoteTextModel(): RemoteTextModelConnection | null {
    const screenTask = currentRemoteScreenTaskSession()
    if (screenTask) return screenTask.activeServer
    const chosen = currentChatModel() ?? getActiveRemoteVisionServer()
    if (chosen) return chosen
    const engine = this.engineModel()
    return engine && engineConnection(engine)
  }

  /** The selected chat model, when an engine beside llama.cpp runs it (MLX, LiteRT). */
  engineModel(): EngineModel | null {
    this.ensureLoaded()
    this.resolveModel()
    return this.modelPath && fs.existsSync(this.modelPath) ? engineModelOf(this.modelPath) : null
  }

  /** Whether text requests go to a remote model server rather than this machine's engine. */
  /** A text model to run: a remote one, or a local model on disk. Background steps that only
   *  improve a result (prompt enhancement) skip when there is none instead of waiting on a load. */
  hasTextModel(): boolean {
    return this.usesRemoteTextModel() || this.modelsExist()
  }

  usesRemoteTextModel(): boolean {
    const remote = this.activeRemoteTextModel()
    // The local grounder comes through the same seam but runs on this Mac: its jobs need admission.
    return remote !== null && !isLocalModelServer(remote)
  }

  /** The active text model's context window, the one fact every budget, the gateway and Settings
   *  read. A remote model has its server's window (budgeted as 1M when the server does not say);
   *  this machine's engine has its context setting. */
  async contextWindowReport(): Promise<ContextWindowReport> {
    const remote = this.activeRemoteTextModel()
    const engine = remote && isEngineConnection(remote) ? this.engineModel() : null
    if (!remote || engine) {
      const tokens = this.engineContextWindow()
      return {
        tokens: engine ? Math.min(tokens, engineModelContext(engine)) : tokens,
        remote: false,
        reported: true
      }
    }
    const reported = await remoteContextWindow(remote)
    return { tokens: reported ?? UNKNOWN_REMOTE_CONTEXT_TOKENS, remote: true, reported: !!reported }
  }

  /** How the active text model takes thinking, from the facts already detected for it: a remote
   *  server's reasoning metadata, or this engine's loaded chat template. */
  async thinkingSupport(): Promise<ThinkingSupport> {
    const remote = this.activeRemoteTextModel()
    if (!remote) return thinkingSupportOf(this.thinkingDialect, { tokenBudget: true })
    const capability = await remoteReasoningCapability(remote)
    return thinkingSupportOf(capability.control, {
      tokenBudget: capability.tokenBudget === true,
      mandatory: capability.mandatory,
      reasoningEffort: capability.reasoningEffort
    })
  }

  async contextWindow(): Promise<number> {
    return (await this.contextWindowReport()).tokens
  }

  /** This machine's llama-server window: what its KV pool holds and what it serves to clients,
   *  whichever model this app's own chat talks to. */
  engineContextWindow(): number {
    this.ensureLoaded()
    return this.ctxSize
  }

  /** A tool turn must fail before generation when the selected remote model cannot plan actions. */
  async toolPlannerPreflight(): Promise<string | null> {
    const remote = this.activeRemoteTextModel()
    if (!remote) return null
    const capability = await remoteNativeToolCapability(remote)
    return capability.status === 'unsupported'
      ? nativeToolPlannerUnavailableMessage(capability)
      : null
  }

  private async completeRemote(
    remote: RemoteTextModelConnection,
    messages: unknown[],
    onDelta: (text: string, kind: 'content' | 'reasoning') => void,
    options: {
      timeoutMs?: number
      maxTokens?: number
      temperature?: number
      topP?: number
      topK?: number
      minP?: number
      presencePenalty?: number
      repeatPenalty?: number
      thinking?: boolean
      signal?: AbortSignal
      responseFormat?: unknown
      tools?: unknown[]
      toolChoice?: string
      onToolCallStart?: (name?: string) => void
      onToolCallReady?: (call: AssembledToolCall) => void
      onWaitStatus?: (label: string) => void
    }
  ): Promise<StreamResult> {
    const engine = isEngineConnection(remote) ? this.engineModel() : null
    if (engine && /"type":"image_url"/.test(JSON.stringify(messages)))
      throw new GenerationFailure('rejected', 'Active chat model does not support image input.')
    // It runs on this computer, so it waits for the same memory and recovery as llama-server.
    if (engine) await this.ensureReady()
    // A caller's cap always goes out (a suggestion's 40 tokens). Auto sends none, so the server's
    // own limit applies instead of a number it may refuse.
    const maxTokens = resolveMaxTokens(options.maxTokens, this.maxTokens)
    return streamRemoteChatCompletion({
      remote: engine ? await engineChat.connect(engine) : remote,
      ...(engine ? { run: await ogaiChat() } : {}),
      request: {
        messages,
        maxTokens: maxTokens > 0 ? maxTokens : undefined,
        temperature: options.temperature ?? this.temperature,
        topP: options.topP ?? this.topP,
        topK: options.topK ?? this.topK,
        minP: options.minP ?? this.minP,
        presencePenalty: options.presencePenalty,
        repeatPenalty: options.repeatPenalty ?? this.repeatPenalty,
        thinking: options.thinking,
        // Same setting the local engine gets — one remote seam, so every remote caller
        // (chat, Web Use, Computer Use) honours the configured thinking cap.
        reasoningBudget: this.liveThinking().budget,
        responseFormat: options.responseFormat,
        tools: options.tools,
        toolChoice: options.toolChoice
      },
      onDelta,
      options: {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        onToolCallStart: options.onToolCallStart,
        onToolCallReady: options.onToolCallReady,
        onWaitStatus: options.onWaitStatus
      }
    })
  }

  async chat(
    message: string,
    images: string[] = [],
    timeoutMs?: number,
    maxTokens?: number,
    opts: {
      requireImages?: boolean
      responseFormat?: unknown
      temperature?: number
      enableThinking?: boolean
      disableThinking?: boolean
      separateReasoning?: boolean
      signal?: AbortSignal
      /** Team gateway mode: the engine has slots, so this call need not wait for another. */
      shared?: boolean
    } = {}
  ): Promise<string> {
    const decodedImages = readImages(images)
    if (opts.requireImages && (images.length === 0 || decodedImages.length !== images.length)) {
      throw new Error(
        'Required model image could not be read. Take a fresh screenshot before retrying.'
      )
    }
    const messages = buildMessages(message, decodedImages, this.systemPrompt)
    return recordAIRequest(
      {
        modality: 'text',
        source: screenTaskRequestSource('Chat'),
        model: this.modelPath,
        request: { messages, ...opts, maxTokens },
        // A preempted background request is recorded as cancelled, not failed.
        signal: withJobSignal(opts.signal)
      },
      async () => {
        const remote = this.activeRemoteTextModel()
        if (remote) {
          return (
            await this.completeRemote(remote, messages, () => {}, {
              timeoutMs,
              maxTokens,
              temperature: opts.temperature,
              thinking: opts.disableThinking ? false : opts.enableThinking,
              signal: opts.signal,
              responseFormat: opts.responseFormat
            })
          ).content
        }
        await this.beginGeneration()
        try {
          this.assertImageInputSupported(images)
          return await this.completeMessages(messages, timeoutMs, maxTokens, opts)
        } finally {
          this.finishGeneration()
        }
      }
    )
  }

  /** Send an exact OpenAI-style message history for model-family policy adapters. */
  async chatMessages(
    messages: ChatMessage[],
    timeoutMs?: number,
    maxTokens?: number,
    opts: {
      responseFormat?: unknown
      temperature?: number
      topP?: number
      topK?: number
      minP?: number
      presencePenalty?: number
      repeatPenalty?: number
      enableThinking?: boolean
      disableThinking?: boolean
      separateReasoning?: boolean
      /** Return a thought the server split out, as <think>…</think>, even with thinking off. */
      keepThought?: boolean
      signal?: AbortSignal
    } = {}
  ): Promise<string> {
    const remote = this.activeRemoteTextModel()
    return recordAIRequest(
      {
        modality: 'text',
        source: screenTaskRequestSource('Messages'),
        model: remote?.model ?? this.modelPath,
        request: { messages, ...opts, maxTokens },
        signal: opts.signal
      },
      async () => {
        if (remote) {
          let thought = ''
          const { content } = await this.completeRemote(
            remote,
            messages,
            (text, kind) => {
              if (opts.keepThought && kind === 'reasoning') thought += text
            },
            {
              timeoutMs,
              maxTokens,
              temperature: opts.temperature,
              topP: opts.topP,
              thinking: opts.disableThinking ? false : opts.enableThinking,
              signal: opts.signal,
              responseFormat: opts.responseFormat
            }
          )
          return thought.trim() ? `<think>${thought.trim()}</think>\n${content}` : content
        }
        await this.beginGeneration()
        try {
          const hasImages = messages.some(
            (message) =>
              Array.isArray(message.content) &&
              message.content.some((part) => part.type === 'image_url')
          )
          this.assertImageInputSupported(hasImages ? ['message-image'] : [])
          return await this.completeMessages(messages, timeoutMs, maxTokens, opts)
        } finally {
          this.finishGeneration()
        }
      }
    )
  }

  private async completeMessages(
    messages: ChatMessage[],
    timeoutMs: number | undefined,
    maxTokens: number | undefined,
    opts: {
      responseFormat?: unknown
      temperature?: number
      topP?: number
      topK?: number
      minP?: number
      presencePenalty?: number
      repeatPenalty?: number
      enableThinking?: boolean
      disableThinking?: boolean
      separateReasoning?: boolean
      keepThought?: boolean
      signal?: AbortSignal
      shared?: boolean
    }
  ): Promise<string> {
    await this.ensureReady()
    const exclusive = <T>(fn: () => Promise<T>): Promise<T> =>
      opts.shared ? fn() : runExclusiveAbortable(this.chatMutex, fn, withJobSignal(opts.signal))
    return exclusive(async () => {
      try {
        const payload: Record<string, unknown> = {
          messages: messages,
          max_tokens: maxTokensForWire(resolveMaxTokens(maxTokens, this.maxTokens)),
          temperature: opts.temperature ?? this.temperature,
          ...samplingPayload({
            topP: opts.topP ?? this.topP,
            topK: opts.topK ?? this.topK,
            minP: opts.minP ?? this.minP,
            repeatPenalty: opts.repeatPenalty ?? this.repeatPenalty
          }),
          ...(opts.presencePenalty === undefined ? {} : { presence_penalty: opts.presencePenalty })
        }
        // Grammar-constrained output: llama.cpp converts the JSON schema to a
        // GBNF grammar so the model can ONLY emit valid matching JSON.
        if (opts.responseFormat) payload.response_format = opts.responseFormat
        // Specialist adapters can require inline <think> output as part of
        // their official protocol. General models use the separated reasoning
        // channel so a long thought does not hide the final policy answer.
        if (opts.enableThinking !== undefined) {
          Object.assign(
            payload,
            reasoningBudgetPayload(opts.enableThinking, this.liveThinking().budget)
          )
          if (opts.separateReasoning) {
            Object.assign(payload, thinkingPayload(opts.enableThinking, this.thinkingDialect))
          } else {
            payload.chat_template_kwargs = { enable_thinking: opts.enableThinking }
          }
        } else if (opts.disableThinking) {
          // Turn off the model's reasoning channel for fast, direct output (its
          // chain-of-thought otherwise eats the token budget and leaves content empty).
          Object.assign(payload, thinkingPayload(false, this.thinkingDialect))
        }
        const body = JSON.stringify(payload)
        currentAIRequest()?.useRuntime(this.runtimeBackend())
        currentAIRequest()?.update({
          effectiveRequest: payload,
          model: this.modelPath,
          backend: this.activeAccelerator()
        })

        console.log(
          `[LLMService] Starting LLM request (timeout: ${timeoutMs === undefined ? 'none' : `${timeoutMs / 1000}s`}, body: ${body.length} chars)...`
        )

        const raw = await this.httpPost(body, timeoutMs, opts.signal)
        currentAIRequest()?.update({ response: JSON.parse(raw) })
        const data = JSON.parse(raw) as {
          usage?: { total_tokens?: number }
          choices?: { message?: { content?: string; reasoning_content?: string } }[]
        }
        console.log('[LLMService] LLM request completed')
        // Best-effort fleet audit: record the local model call if enrolled in a
        // console. The fleet console is a pro feature — it registers this hook in
        // its activation; the free build has no hook and this is a no-op.
        try {
          const tokens = data.usage?.total_tokens ?? 0
          const modelName = path.basename(this.modelPath) || 'local-llm'
          callHook('console.recordModelCall', modelName, tokens, 'ok', false)
        } catch {
          /* audit is never load-bearing */
        }
        const message = data.choices?.[0]?.message
        const content = message?.content ?? ''
        const reasoning = message?.reasoning_content?.trim() ?? ''
        if (
          (opts.enableThinking || opts.keepThought) &&
          reasoning &&
          !/<think\b[^>]*>/i.test(content)
        ) {
          return `<think>${reasoning}</think>\n${content}`
        }
        return content
      } catch (e: unknown) {
        console.error('[LLMService] Chat error:', e instanceof Error ? e.message : e)
        throw e
      }
    })
  }

  // Streaming variant of chat(): posts with stream:true and invokes `onDelta`
  // for each token as it arrives. Separates the model's reasoning channel
  // (delta.reasoning_content, or text inside <think>…</think>) from the answer
  // (delta.content). Returns the full answer text when the stream ends.
  async chatStream(
    message: string,
    images: string[] = [],
    onDelta: (text: string, kind: 'content' | 'reasoning') => void,

    opts: { temperature?: number; thinking?: boolean; signal?: AbortSignal } = {},
    maxTokens?: number,
    timeoutMs?: number
  ): Promise<ChatStreamResult> {
    const messages = buildMessages(message, readImages(images), this.systemPrompt)
    return recordAIRequest(
      {
        modality: 'text',
        source: screenTaskRequestSource('Chat stream'),
        model: this.modelPath,
        request: { messages, ...opts, maxTokens },
        signal: opts.signal
      },
      async (log) => {
        const resolvedMaxTokens = resolveMaxTokens(maxTokens, this.maxTokens)
        const remote = this.activeRemoteTextModel()
        if (remote) {
          const result = await this.completeRemote(remote, messages, onDelta, {
            timeoutMs,
            maxTokens: resolvedMaxTokens,
            temperature: opts.temperature,
            thinking: opts.thinking,
            signal: opts.signal
          })
          return {
            ...withContextMetrics(result, messages, {
              contextWindowTokens: await this.contextWindow(),
              computeBackend: remote.computeBackend ?? 'Remote'
            }),
            maxTokens: resolvedMaxTokens
          }
        }
        await this.beginGeneration()
        try {
          this.assertImageInputSupported(images)
          await this.ensureReady()
          const payload: Record<string, unknown> = {
            messages,
            max_tokens: maxTokensForWire(resolvedMaxTokens),
            temperature: opts.temperature ?? this.temperature,
            ...this.samplingPayload(),
            stream: true,
            // Ask for the token counts. Without this the final chunk carries no usage, so the app can
            // report how long a generation took but never how many tokens it produced.
            stream_options: { include_usage: true },
            // Thinking control: when on, ask the template to emit reasoning and have
            // llama.cpp split it into reasoning_content (deepseek-style); when off,
            // suppress it so the token budget goes to the answer.
            ...thinkingPayload(!!opts.thinking, this.thinkingDialect),
            ...reasoningBudgetPayload(!!opts.thinking, this.liveThinking().budget)
          }
          const body = JSON.stringify(payload)
          log.update({
            effectiveRequest: payload,
            model: this.modelPath,
            backend: this.activeAccelerator()
          })

          // Single SSE transport (llm/stream.ts). The plain chat path sends no tools, so
          // the returned toolCalls are always empty — take only the answer text.
          log.useRuntime(this.runtimeBackend())
          const result = await streamCompletion(this.port, body, onDelta, {
            signal: opts.signal,
            timeoutMs
          })
          return {
            ...withContextMetrics(result, messages, {
              contextWindowTokens: await this.contextWindow(),
              computeBackend: this.ranOnLabel()
            }),
            maxTokens: resolvedMaxTokens
          }
        } finally {
          this.finishGeneration()
        }
      }
    )
  }

  // Lower-level streaming turn over a RAW messages array with optional tool-calling.
  // Powers the agentic tool loop (tools.ts): streams reasoning + answer via `onDelta`
  // (same channels as chatStream) AND accumulates any tool_calls the model emits, so a
  // tools turn streams thinking -> (the loop surfaces the tool step) -> the answer, all
  // through one path. Returns the streamed answer text + the assembled tool calls for
  // this round (empty when the model answered instead of calling a tool).
  async streamChat(
    messages: unknown[],
    onDelta: (text: string, kind: 'content' | 'reasoning') => void,
    opts: {
      temperature?: number
      topP?: number
      topK?: number
      minP?: number
      presencePenalty?: number
      repeatPenalty?: number
      thinking?: boolean
      signal?: AbortSignal
      tools?: unknown[]
      toolChoice?: string
      maxTokens?: number
      responseFormat?: unknown
      onToolCallStart?: (name?: string) => void
      onToolCallReady?: (call: AssembledToolCall) => void
      /** A remote server is still queueing this turn or loading its model. */
      onWaitStatus?: (label: string) => void
    } = {},
    timeoutMs?: number
  ): Promise<StreamResult> {
    const remote = this.activeRemoteTextModel()
    return recordAIRequest(
      {
        modality: 'text',
        source: screenTaskRequestSource('Tool / task turn'),
        model: remote?.model ?? this.modelPath,
        request: { messages, ...opts },
        signal: opts.signal
      },
      async (log) => {
        if (remote) {
          const result = await this.completeRemote(remote, messages, onDelta, {
            timeoutMs,
            maxTokens: opts.maxTokens,
            temperature: opts.temperature,
            topP: opts.topP,
            topK: opts.topK,
            minP: opts.minP,
            presencePenalty: opts.presencePenalty,
            repeatPenalty: opts.repeatPenalty,
            thinking: opts.thinking,
            signal: opts.signal,
            responseFormat: opts.responseFormat,
            tools: opts.tools,
            toolChoice: opts.toolChoice,
            onToolCallStart: opts.onToolCallStart,
            onToolCallReady: opts.onToolCallReady,
            onWaitStatus: opts.onWaitStatus
          })
          return withContextMetrics(result, messages, {
            contextWindowTokens: await this.contextWindow(),
            tools: opts.tools,
            computeBackend: remote.computeBackend ?? 'Remote'
          })
        }
        await this.beginGeneration()
        try {
          await this.ensureReady()
          const payload: Record<string, unknown> = {
            messages,
            max_tokens: maxTokensForWire(resolveMaxTokens(opts.maxTokens, this.maxTokens)),
            temperature: opts.temperature ?? this.temperature,
            ...samplingPayload({
              topP: opts.topP ?? this.topP,
              topK: opts.topK ?? this.topK,
              minP: opts.minP ?? this.minP,
              repeatPenalty: opts.repeatPenalty ?? this.repeatPenalty
            }),
            ...(opts.presencePenalty === undefined
              ? {}
              : { presence_penalty: opts.presencePenalty }),
            stream: true,
            // Ask for the token counts. Without this the final chunk carries no usage, so the app can
            // report how long a generation took but never how many tokens it produced.
            stream_options: { include_usage: true },
            ...thinkingPayload(!!opts.thinking, this.thinkingDialect),
            ...reasoningBudgetPayload(!!opts.thinking, this.liveThinking().budget)
          }
          if (opts.responseFormat) payload.response_format = opts.responseFormat
          if (opts.tools && opts.tools.length) {
            payload.tools = opts.tools
            payload.tool_choice = opts.toolChoice ?? 'auto'
          }
          const body = JSON.stringify(payload)
          log.update({
            effectiveRequest: payload,
            model: this.modelPath,
            backend: this.activeAccelerator()
          })

          // Single SSE transport (llm/stream.ts) — same path as chatStream, but the
          // assembled tool calls are surfaced too (this powers the agentic loop).
          log.useRuntime(this.runtimeBackend())
          const result = await streamCompletion(this.port, body, onDelta, {
            signal: opts.signal,
            timeoutMs,
            onToolCallStart: opts.onToolCallStart,
            onToolCallReady: opts.onToolCallReady
          })
          return withContextMetrics(result, messages, {
            contextWindowTokens: await this.contextWindow(),
            tools: opts.tools,
            computeBackend: this.ranOnLabel()
          })
        } finally {
          this.finishGeneration()
        }
      }
    )
  }

  stop(): void {
    this.launchGeneration++
    this.initialized = false
    this.intentionalStop = true
    if (this.server) {
      this.intentionalStop = true // deliberate shutdown — don't auto-restart
      this.server.kill()
      this.server = null
      this.initialized = false
      this.invalidateHealth()
    }
  }

  /** Resolve true if `proc` exits within `timeoutMs`, false on timeout — the wait primitive the
   *  teardown escalation polls between SIGTERM and SIGKILL. */
  private waitForProcExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      const onExit = (): void => {
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        proc.off('close', onExit)
        resolve(false)
      }, timeoutMs)
      proc.once('close', onExit)
    })
  }

  /**
   * Cleanly unload the engine: stop generating, terminate llama-server (SIGTERM → SIGKILL if it
   * hangs on a Metal/GGML shutdown abort), WAIT for it to actually die, then reap anything still
   * bound to the port. Awaitable so the UI (and app-quit) can confirm the port is free — this is
   * the fix for "the engine can't be unloaded without a force-quit / reboot" that blocked LM Studio.
   */
  /** SIGTERM→SIGKILL a specific process and wait for it to actually exit. Rechecks liveness inside
   *  terminateEngine so a race with natural exit doesn't mislabel the outcome. */
  private terminateProc(proc: ChildProcess): Promise<TeardownOutcome> {
    return terminateEngine(
      {
        isAlive: () => proc.exitCode === null && proc.signalCode === null,
        sendSignal: (sig) => {
          try {
            proc.kill(sig)
          } catch {
            /* already gone */
          }
        },
        waitForExit: (ms) => this.waitForProcExit(proc, ms)
      },
      ENGINE_TEARDOWN_GRACE_MS
    )
  }

  async unload(keepPaused = false): Promise<{ outcome: TeardownOutcome; stopped: boolean }> {
    this.launchGeneration++
    // A failed unload leaves the model in memory: say so, so nothing else starts beside it.
    const freed = await engineChat.free().then(
      () => true,
      (error: unknown) => {
        console.error('[LLMService] the chat model could not be freed:', error)
        return false
      }
    )
    this.paused = true // stop the on-demand respawn path from warming a new server mid-teardown
    let outcome: TeardownOutcome = 'already-dead'
    // Terminate the current engine AND any that an in-flight init assigns after our snapshot: an
    // init() that entered _doInit but hasn't set this.server yet would otherwise survive. Await the
    // pending init, then tear down whatever it spawned. Re-assert intentionalStop each round because
    // _doInit clears it when it adopts a fresh process. Bounded so a pathological respawn storm
    // can't loop forever.
    for (let round = 0; round < 4; round++) {
      this.intentionalStop = true
      const proc = this.server
      if (proc) {
        outcome = await this.terminateProc(proc)
        if (this.server === proc) {
          this.server = null
        }
      }
      const pending = this.initPromise
      if (pending === null) {
        break // no in-flight init to race with — done
      }
      await pending.catch(() => {}) // NOSONAR: finish this spawn before checking for another process.
    }
    this.initialized = false
    // Safety net: reap any llama-server WE own still holding the port (a forked/stuck child).
    // Other apps' engines on that port are not ours: we never touch them, and they never block
    // eviction. What a competing model needs is OUR engine gone, which `outcome` reports.
    this.reapOrphansOnPort(this.port)
    // Leave the engine down but allow a future explicit start; releasePause clears the block
    // without warming a server (on-demand — the next chat/tool turn respawns).
    if (!keepPaused) this.paused = false
    this.invalidateHealth()
    return { outcome, stopped: freed && outcome !== 'stuck' }
  }

  /** Set by the image runtime (imagegen.ts): how to evict a resident image server
   *  when a chat/tool turn needs the LLM back while it's paused. Kept as a hook so
   *  this module never imports the image runtime (layering). */
  private resumeFromPauseHook: (() => void) | null = null
  setResumeFromPauseHook(fn: () => void): void {
    this.resumeFromPauseHook = fn
  }

  /** Pause for image generation: free the server and block respawns until resumed. */
  pause(): void {
    this.paused = true
    this.stop()
  }

  /** Eviction must finish before a competing model starts. pause() only signals the
   *  child, while unload() waits for exit and handles an in-flight init. */
  private async pauseAndWait(): Promise<void> {
    const { stopped } = await this.unload(true)
    if (!stopped) {
      throw new Error('The chat model did not stop; image generation cannot start safely.')
    }
  }

  /** Clear the pause block WITHOUT warming the server. The server stays down and lazily
   *  respawns on the next chat/tool turn, freeing its RAM in the meantime. */
  releasePause(): void {
    this.paused = false
  }

  /** This engine as a ManagedRuntime for the shared residency seam (runtime-manager),
   *  so the chat model is managed identically to image/STT/TTS — one code path. */
  /** What the chat engine holds once its model is loaded, in MB: the weights with projector and
   *  MTP companion, plus an allowance for the KV cache (about 64 MB per 1K context at f16; q8_0
   *  halves it, q4_0 quarters it) and the server's own buffers. */
  expectedResidentMB(): number {
    // Team-mode slots add their recurrent state and any growth of the shared pool (none in single).
    return this.baseResidentMB() + (this.launchedSlotPlan?.extraMB ?? 0)
  }

  private baseResidentMB(): number {
    const kvScale = this.kvCacheType === 'q4_0' ? 0.25 : this.kvCacheType === 'q8_0' ? 0.5 : 1
    return this.localWeightsGb() * 1024 + (this.ctxSize / 1024) * 64 * kvScale + 300
  }

  get runtime(): ManagedRuntime {
    return {
      modality: 'llm',
      footprintMB: () =>
        (this.server && this.initialized) || engineChat.holds() ? this.expectedResidentMB() : 0,
      expectedMB: () => this.expectedResidentMB(),
      evict: () =>
        this.evictionGate ? this.evictionGate(() => this.pauseAndWait()) : this.pauseAndWait(),
      release: () => {
        this.releasePause()
      }
    }
  }

  /** The selected model is loaded or can answer now, on whichever engine runs it. */
  isReady(): boolean {
    const engine = this.engineModel()
    return engine ? engineChat.isReady(engine.name) : this.initialized
  }

  /** Where a request for the selected model goes when an engine beside llama.cpp runs it. */
  async engineAddress(): Promise<RemoteTextModelConnection | null> {
    const engine = this.engineModel()
    return engine && engineChat.connect(engine)
  }

  /** llama-server is up. Only for what is asked of llama-server itself, on its own port. */
  llamaServerReady(): boolean {
    return this.initialized
  }

  /** An engine is running or on its way up (a launch already in flight). */
  private engineUp(): boolean {
    return (
      this.initialized ||
      this.server !== null ||
      this.initPromise !== null ||
      engineChat.isStarting() ||
      engineChat.holds()
    )
  }

  /** True when the server process is alive but the model hasn't finished loading
   *  yet — the normal several-second warm-up (gemma-4 at -ngl 99 isn't instant).
   *  Lets Health show "Loading model…" instead of a scary "server is not running"
   *  during a cold start. */
  isStarting(): boolean {
    return engineChat.isStarting() || (this.server !== null && !this.initialized)
  }

  /** Human, actionable reason the chat server failed to start (null when healthy
   *  or never failed). Surfaced in the Health panel so "Down" explains itself. */
  lastError(): string | null {
    const engine = this.engineModel()
    return engine ? engineChat.lastError(engine.name) : this.lastErrorMsg
  }

  hasDeviceFault(): boolean {
    return this.deviceFaultAt !== null
  }

  /** Why an earlier engine did not start, when the running one took over from it. */
  takeover(): string | undefined {
    return this.engineTakeover
  }

  /** Which installed engine the loaded server came from. */
  build(): string | undefined {
    return this.engineBuild
  }

  /** The NPU compile of a chat model with the chat server's own graph settings, on a port of its own; null where
   *  no OpenVINO build ships (every machine but Windows). `modelPath` defaults to the loaded chat model. */
  npuCompileJob(port: number, modelPath = this.modelPath): NpuCompileJob | null {
    const serverPath = binRoots()
      .map((root) => path.join(root, 'llama-openvino', exe('llama-server')))
      .find((candidate) => fs.existsSync(candidate))
    if (!serverPath || !modelPath || !fs.existsSync(modelPath)) return null
    const args = withArg(
      withArg(this.launchArgsFor(this.ctxSize, 99, serverPath), '-m', modelPath),
      '--port',
      String(port)
    )
    // Another model's projector is not this model's; the text graph is what the NPU compiles.
    const own = modelPath === this.modelPath ? args : withoutArg(args, '--mmproj')
    const env = engineSpawnEnv({
      platform: process.platform,
      binDir: path.dirname(serverPath),
      currentEnv: process.env,
      compiledCacheDir: npuCacheDir()
    })
    return { modelPath, serverPath, args: own, port, env }
  }

  /** The key of the loaded chat model's NPU compile, when this machine has the OpenVINO build. */
  npuCompileKeyFor(modelPath = this.modelPath): string | null {
    const job = this.npuCompileJob(0, modelPath)
    return job ? npuCompileKey(modelPath, job.args) : null
  }

  private recordNpuCompiled(): void {
    try {
      const key = this.npuCompileKeyFor()
      if (key) npuCompiler.markReady(key, this.modelPath)
    } catch (error) {
      console.error('[LLMService] could not record the NPU compile:', error)
    }
  }

  /** A request that asked for a device (a /v1/run plan or pin) finds the server on another one its ladder
   *  does not start with: an NPU request loaded it on the NPU, and the next request without a device belongs
   *  on the GPU. Only a request's own preference moves the server, so the saved setting never restarts it. */
  async offRequestedBackend(): Promise<boolean> {
    // Another engine's model has one place to run here.
    if (this.engineModel()) return false
    const asked = requestBackendPreference('llm')
    if (!asked || !this.isReady() || this.usesRemoteTextModel() || ogaiEPackDir(this.modelPath))
      return false
    return runsOffLadder(this.currentBackend, await nativeLadder('llm', undefined, asked))
  }

  gpuBackend(): NativeBackend | undefined {
    return this.currentBackend === 'cpu' ? undefined : this.currentBackend
  }

  shouldBeRunning(): boolean {
    // The engine API starts itself again on the next request, so nothing here restarts it.
    if (this.engineModel()) return false
    return (
      !this.paused && !this.intentionalStop && this.lastWorkingLaunch !== null && !this.initPromise
    )
  }

  async healthCheck(): Promise<boolean> {
    const proc = this.server
    if (
      !proc ||
      proc.killed ||
      proc.exitCode !== null ||
      proc.signalCode !== null ||
      this.hasDeviceFault()
    )
      return false
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/health`, {
        signal: AbortSignal.timeout(3000)
      })
      await response.body?.cancel()
      // The process may have been replaced while the request was in flight.
      return response.status === 200 && (this.server as ChildProcess | null) === proc
    } catch {
      return false
    }
  }

  /** Fault recovery shares the crash budget and never writes the user's settings. */
  async restartSameModel(): Promise<void> {
    if (this.recoveryPromise) return this.recoveryPromise
    const now = Date.now()
    this.restartTimes = this.restartTimes.filter((time) => now - time < 120_000)
    if (this.restartTimes.length >= 3) {
      this.lastErrorMsg =
        'Model server stopped repeatedly. Automatic restart limit reached. Check GPU memory and use Restart after fixing the cause.'
      this.invalidateHealth()
      throw new GenerationFailure('engine_crashed', this.lastErrorMsg)
    }
    this.restartTimes.push(now)
    this.recoveryModel = { path: this.modelPath, mmproj: this.mmProjPath }
    this.recoveryPromise = (async () => {
      this.stop()
      await engineChat.free()
      await this.init()
      if (!this.isReady())
        throw new GenerationFailure(
          'engine_start_failed',
          'Server did not come back up — check the model is downloaded'
        )
    })().finally(() => {
      this.recoveryModel = null
      this.recoveryPromise = null
    })
    return this.recoveryPromise
  }

  /** Hard restart: kill the server and spawn it fresh (picks up a model swap or
   *  recovers a crashed/hung instance). Used by "Configure for me", the Health
   *  panel's restart action, and the Models screen dev control. Clears `paused`
   *  so a manual restart always recovers even while paused for image gen, and
   *  throws if the server fails to come back up so the caller can surface it. */
  async restart(): Promise<void> {
    this.paused = false
    this.stop()
    await engineChat.free()
    this.initialized = false
    this.resolveModel()
    await this.init()
    if (!this.isReady())
      throw new GenerationFailure(
        'engine_start_failed',
        'Server did not come back up — check the model is downloaded'
      )
  }
}

/** `args` with `flag` set to `value`, added when missing. */
function withArg(args: string[], flag: string, value: string): string[] {
  const at = args.indexOf(flag)
  return at < 0 ? [...args, flag, value] : args.map((arg, i) => (i === at + 1 ? value : arg))
}

function withoutArg(args: string[], flag: string): string[] {
  const at = args.indexOf(flag)
  return at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 2)]
}

/** A remote server that does not report its window: budget as if it were 1M tokens. */
const UNKNOWN_REMOTE_CONTEXT_TOKENS = 1_000_000

export const llm = new LLMService()
// With a remote text model the chat runs on another machine, so chat jobs need no admission here.
modalityQueue.setRemoteEngine('llm', () => llm.usesRemoteTextModel())
registerModelEvictor('chat', async () => {
  const result = await llm.unload()
  if (!result.stopped) throw new Error('Chat model did not stop; cannot free memory for Decision.')
})
