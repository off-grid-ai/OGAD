/** Electron IPC payloads shared by main, preload, and renderer type-checks. */
import type { GenerationMetrics } from './generation-metrics'
import type { KeepLoadedPlan } from './keep-loaded-plan'

export interface UserProfileContract {
  role?: string
  companySize?: string
  aiUsageFrequency?: string
  primaryTools?: string[]
  painPoints?: string[]
  primaryUseCase?: string
  privacyConcern?: string
  expectedBenefit?: string
  referralSource?: string
  completedAt?: string
}

/** Which screen a conversation belongs to: Chat, or God. */
export type ConversationSurface = 'chat' | 'god'

export interface RagConversationContract {
  id: string
  title: string | null
  project_id?: string | null
  /** 'god' for a God conversation; null or absent for Chat. */
  surface?: string | null
  origin_device_id?: string | null
  origin_device_name?: string | null
  created_at: string
  updated_at: string
  message_count?: number
  /** The last turn, for the chat list's one-line preview (see chatListPreviewLine). */
  last_role?: string | null
  last_content?: string | null
}

export interface RagMessageContract {
  id: number
  uuid?: string
  conversation_id: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  context: string | null
  origin_device_id?: string | null
  origin_device_name?: string | null
  created_at: string
  /** Where this shown message sits among its versions (0-based), when it has others. */
  versions?: { index: number; count: number }
}

export interface ResponseCutoffContract {
  /**
   * `max_tokens`: the reply hit the length limit. `tools_left_out`: the conversation filled the
   * context, so the model answered with no tools offered.
   */
  reason: 'max_tokens' | 'tools_left_out'
  /** The limit sent; absent when the server's own limit applied. */
  maxTokens?: number
}

export interface RagChatResultContract {
  answer: string
  context?: Record<string, unknown>
  cutoff?: ResponseCutoffContract
  /** How the generation performed, when the run was measured. */
  metrics?: GenerationMetrics
}

/** One reply still owned by the main process, used to reattach chat UI after navigation. */
export interface ActiveChatStreamContract {
  streamId: string
  conversationId: string
  messageId?: string
  content: string
  reasoning: string
  /** The caller asked the remote/local model for thinking, even if no readable token arrived yet. */
  reasoningRequested: boolean
  phase:
    | 'waiting'
    | 'thinking'
    | 'answering'
    | 'loading_model'
    | 'loading_image_model'
    | 'generating_image'
    | 'loading_video_model'
    | 'generating_video'
  tools?: Array<{
    name: string
    status: 'running' | 'completed' | 'failed' | 'pending'
    result?: string
  }>
}

export interface PermissionStatusContract {
  accessibility: boolean
  screenRecording: boolean
  localNetwork: boolean
  allGranted: boolean
  /** 'ask' = the system prompt can still show; 'blocked' = only System Settings can change it. */
  microphone?: 'granted' | 'ask' | 'blocked'
}

/** Status values rendered by Settings -> System health. Process state, installed
 * one-shot helpers, and TCC grants are intentionally distinct: calling every
 * usable thing "Running" made the panel claim idle helpers and permissions were
 * processes. */
export type SystemHealthComponentStatusContract =
  'ready' | 'idle' | 'starting' | 'down' | 'not_installed' | 'installed' | 'granted' | 'denied'

/** User-facing labels are part of the IPC contract so main and renderer cannot
 * independently reinterpret the same status record. */
export const SYSTEM_HEALTH_STATUS_LABELS: Record<SystemHealthComponentStatusContract, string> = {
  ready: 'Running',
  idle: 'Not loaded',
  starting: 'Starting',
  down: 'Error',
  not_installed: 'Not set up',
  installed: 'Installed',
  granted: 'Granted',
  denied: 'Permission needed'
}

export interface SystemHealthComponentContract {
  id: string
  label: string
  status: SystemHealthComponentStatusContract
  detail?: string
  port?: number
  /** True if the renderer can offer a restart affordance for this component. */
  canRestart?: boolean
}

export interface SystemHealthContract {
  ramGb: number
  /** An Intel Mac, where every engine runs on the processor: the picks stay small. */
  processorOnly?: boolean
  activeModel: string | null
  /** The name a person reads for `activeModel`. Screens show this, never the id. */
  activeModelName: string | null
  components: SystemHealthComponentContract[]
}

export interface CacheCleanupResultContract {
  success: true
  /** HTTP cache bytes reclaimed when Electron can measure them; null otherwise. */
  freedBytes: number | null
}

export const CACHE_CLEANUP_CHANNEL = 'storage:clear-cache'

export type ArtifactKindContract = 'html' | 'svg' | 'mermaid' | 'react' | 'text' | 'image'

/** Public API credential metadata. The secret is returned only at creation. */
export interface GatewayApiKeyContract {
  id: string
  name: string
  prefix: string
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  revokedAt: number | null
  /** Set on a key Sync issued to a paired device; revoked when that device is forgotten. */
  deviceId?: string
}

export interface GatewayApiKeySettingsContract {
  enabled: boolean
  keys: GatewayApiKeyContract[]
}

/** A chat model the gateway can keep loaded. */
export interface KeepLoadedCandidateContract {
  id: string
  name: string
}

export interface KeepLoadedModelStatusContract {
  id: string
  status: 'loaded' | 'loading' | 'unloaded' | 'failed'
}

/** The gateway's "keep loaded" set: the saved models, their memory plan and the router's state. */
export interface KeepLoadedStateContract {
  selected: string[]
  candidates: KeepLoadedCandidateContract[]
  plan: KeepLoadedPlan
  router: {
    state: 'off' | 'starting' | 'running' | 'error'
    message: string | null
    port: number | null
    /** A newer llama.cpp is installed; the router moves to it when restarted. */
    engineUpdateReady: boolean
  }
  models: KeepLoadedModelStatusContract[]
}
