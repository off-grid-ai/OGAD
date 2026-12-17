import { describeModel, isGrounderModel, remoteServerDisplayName } from '@offgrid/models'

export const REMOTE_VISION_PROVIDERS = [
  'local',
  'ollama',
  'lmstudio',
  'ogad',
  'openrouter',
  'custom'
] as const

export type RemoteVisionProvider = (typeof REMOTE_VISION_PROVIDERS)[number]

export type RemoteVisionModality = 'text' | 'image' | 'video' | 'transcription' | 'voice'
export type RemoteVisionSelections = Partial<Record<RemoteVisionModality, string>>
export type RemoteVisionTaskRole = 'grounding' | 'decision'
export type RemoteVisionRoleSelections = Partial<Record<RemoteVisionTaskRole, string>>
/** Speech, transcription and video engines by name, for a server whose /v1/models says only ids. */
const SPEECH_MODEL_NAME =
  /(^|[^a-z])(tts|kokoro|piper|xtts|orpheus|parler|melo|chatterbox|styletts|zonos)([^a-z]|$)/i
const TRANSCRIPTION_MODEL_NAME =
  /(^|[^a-z])(whisper|parakeet|asr|stt|transcribe|canary|moonshine|sensevoice)([^a-z]|$)/i
const VIDEO_MODEL_NAME =
  /(^|[^a-z])(sora|veo|wan|ltx|ltxv|hunyuanvideo|cogvideox|seedance|kling)([^a-z]|$)/i

/**
 * What a model is for, from its id alone: a plain OpenAI-compatible /v1/models (Kokoro-FastAPI,
 * Speaches, LocalAI) lists `kokoro` or `tts-1` with no kind or output fields, and reading those as
 * chat models left Speak on the built-in voice. Undefined when the name says nothing.
 */
export function remoteModalityFromName(
  id: string
): Extract<RemoteVisionModality, 'voice' | 'transcription' | 'video'> | undefined {
  // The model's own name, not the folder or publisher before it: a chat model kept in
  // `/models/piper/` is still a chat model, while `hexgrad/Kokoro-82M` is still a voice.
  const name = id.split(/[\\/]/).pop() ?? id
  if (SPEECH_MODEL_NAME.test(name)) return 'voice'
  if (TRANSCRIPTION_MODEL_NAME.test(name)) return 'transcription'
  if (VIDEO_MODEL_NAME.test(name)) return 'video'
  return undefined
}

export interface RemoteVisionCatalogModel {
  id: string
  name: string
  kind: RemoteVisionModality
  /** A Computer Use specialist's role, as an Off Grid gateway declares it (its kind
   *  `grounding_specialist` or `decision_specialist`). */
  role?: RemoteVisionTaskRole
  inputModalities?: string[]
  outputModalities?: string[]
  supportedParameters?: string[]
  reasoning?: boolean
  /** The model the server is running now (an Off Grid gateway marks it). */
  active?: boolean
  /** The server did not say what the model takes in (plain OpenAI /v1/models: oMLX, vLLM...).
   *  The app checks images once, when the model is chosen. */
  inputModalitiesUnknown?: boolean
}

/**
 * The Computer Use role a remote server's model plays, or null for a chat model. A server lists its
 * Computer Use specialists beside its chat models. An Off Grid gateway declares each one's role;
 * for other servers a decider produces decisions and a grounder is named by the shared grounder rule.
 */
export function remoteCatalogRole(
  model: Pick<RemoteVisionCatalogModel, 'id' | 'role' | 'outputModalities'>
): RemoteVisionTaskRole | null {
  if (model.role) return model.role
  // Servers that do not declare roles (other apps, catalogs saved before roles were declared).
  if (model.outputModalities?.includes('decisions')) return 'decision'
  if (isGrounderModel(model.id)) return 'grounding'
  return null
}

/** A remote model a person can chat with: a text model that is not a Computer Use specialist. */
export function isRemoteChatModel(
  model: Pick<RemoteVisionCatalogModel, 'id' | 'kind' | 'role' | 'outputModalities'>
): boolean {
  return model.kind === 'text' && remoteCatalogRole(model) === null
}

export interface RemoteVisionSavedServer {
  id: string
  name: string
  provider: Exclude<RemoteVisionProvider, 'local'>
  endpoint: string
  model: string
  enabled?: boolean
  mediaModels?: RemoteVisionSelections
  roleModels?: RemoteVisionRoleSelections
  modelCatalog?: RemoteVisionCatalogModel[]
  hasApiKey: boolean
  /** The user has confirmed that this remote server can receive screen images. */
  screenFramesAllowed: boolean
}

export interface RemoteVisionModelReference {
  serverId: string
  modelId: string
}

export interface RemoteVisionInventoryModel {
  id: string
  name: string
  kind: 'vision' | 'image' | 'video' | 'transcription' | 'speech' | 'computer_use'
  org: string
  description: string
  files: []
  /** 'Remote', plus 'Decision' for a server's decision model: the same tag local deciders carry. */
  tags: readonly string[]
  remoteServerId: string
  remoteModelId: string
}

const REMOTE_VISION_MODEL_PREFIX = 'remote-vision:'

/** Stable inventory id for a model that belongs to a saved remote server. */
export function remoteVisionModelId(serverId: string, modelId: string): string {
  return `${REMOTE_VISION_MODEL_PREFIX}${encodeURIComponent(serverId)}:${encodeURIComponent(modelId)}`
}

/** Parse only ids created by remoteVisionModelId. */
export function parseRemoteVisionModelId(value: string): RemoteVisionModelReference | null {
  if (!value.startsWith(REMOTE_VISION_MODEL_PREFIX)) return null
  const encoded = value.slice(REMOTE_VISION_MODEL_PREFIX.length)
  const separator = encoded.indexOf(':')
  if (separator < 1 || separator === encoded.length - 1) return null
  try {
    const serverId = decodeURIComponent(encoded.slice(0, separator))
    const modelId = decodeURIComponent(encoded.slice(separator + 1))
    return serverId && modelId ? { serverId, modelId } : null
  } catch {
    return null
  }
}

export function remoteVisionInventoryModels(
  servers: RemoteVisionSavedServer[]
): RemoteVisionInventoryModel[] {
  return servers.flatMap((server) => {
    if (server.enabled === false) return []
    const selections: RemoteVisionSelections = server.mediaModels ?? { text: server.model }
    const entry = (
      modelId: string,
      kind: RemoteVisionInventoryModel['kind'],
      catalogKind: RemoteVisionModality,
      tags: readonly string[] = ['Remote']
    ): RemoteVisionInventoryModel => {
      // The shared resolver names it: the advertised name for this kind, else a catalog
      // name, else a cleaned provider id. Never a file path or the server's name.
      const advertised = server.modelCatalog?.filter(
        (model) => model.id === modelId && model.kind === catalogKind
      )
      const name = describeModel(remoteVisionModelId(server.id, modelId), {
        remote: [{ serverId: server.id, models: advertised ?? [] }]
      }).displayName
      return {
        id: remoteVisionModelId(server.id, modelId),
        name,
        kind,
        org: remoteServerDisplayName(server.name),
        description: `Runs through ${remoteServerDisplayName(server.name)}.`,
        files: [] as [],
        tags,
        remoteServerId: server.id,
        remoteModelId: modelId
      }
    }
    const media = (['text', 'image', 'video', 'transcription', 'voice'] as const).flatMap((modality) => {
      const modelId = selections[modality]
      if (!modelId) return []
      const kind =
        modality === 'text'
          ? ('vision' as const)
          : modality === 'voice'
            ? ('speech' as const)
            : modality
      return [entry(modelId, kind, modality)]
    })
    // A server's Computer Use roles (grounding, decision) are its Computer Use models, listed
    // with them as the local ones are. One entry per model: a model already listed is not twice.
    const listed = new Set(media.map((model) => model.id))
    const roles = (['grounding', 'decision'] as const).flatMap((role) => {
      const modelId = server.roleModels?.[role]
      if (!modelId) return []
      const id = remoteVisionModelId(server.id, modelId)
      if (listed.has(id)) return []
      listed.add(id)
      // Tagged like local task models, so every list can tell a decider from a grounder.
      return [
        entry(
          modelId,
          'computer_use',
          'text',
          role === 'decision' ? ['Remote', 'Decision'] : ['Remote']
        )
      ]
    })
    return [...media, ...roles]
  })
}

export interface RemoteVisionServerSettings {
  provider: RemoteVisionProvider
  endpoint: string
  model: string
  mediaModels?: RemoteVisionSelections
  roleModels?: RemoteVisionRoleSelections
  modelCatalog?: RemoteVisionCatalogModel[]
  hasApiKey: boolean
  activeServerId: string | null
  servers: RemoteVisionSavedServer[]
}

export interface RemoteVisionServerUpdate {
  provider: RemoteVisionProvider
  endpoint: string
  model: string
  mediaModels?: RemoteVisionSelections
  roleModels?: RemoteVisionRoleSelections
  modelCatalog?: RemoteVisionCatalogModel[]
  serverId?: string
  name?: string
  apiKey?: string
  clearApiKey?: boolean
  screenFramesAllowed?: boolean
  /** This server's own on/off; off keeps it saved and leaves the other servers alone. */
  enabled?: boolean
}

export interface RemoteVisionConnectionResult {
  provider?: RemoteVisionProvider
  ok: boolean
  latencyMs: number
  error?: string
  models?: RemoteVisionCatalogModel[]
}

const REMOTE_VISION_DEFAULTS: Record<Exclude<RemoteVisionProvider, 'local' | 'custom'>, string> = {
  ollama: 'http://127.0.0.1:11434/v1',
  lmstudio: 'http://127.0.0.1:1234/v1',
  ogad: 'http://127.0.0.1:7878/v1',
  openrouter: 'https://openrouter.ai/api/v1'
}

export function remoteVisionEndpoint(provider: RemoteVisionProvider, endpoint: string): string {
  if (provider === 'local') return ''
  if (provider === 'custom') return endpoint.trim().replace(/\/+$/, '')
  return endpoint.trim().replace(/\/+$/, '') || REMOTE_VISION_DEFAULTS[provider] || ''
}

export function remoteVisionProviderForEndpoint(endpoint: string): RemoteVisionProvider {
  const normalized = endpoint.trim().toLowerCase()
  if (normalized.includes('openrouter.ai')) return 'openrouter'
  if (/:(?:11434)(?:\/|$)/.test(normalized)) return 'ollama'
  if (/:(?:1234)(?:\/|$)/.test(normalized)) return 'lmstudio'
  if (/:(?:7878)(?:\/|$)/.test(normalized)) return 'ogad'
  return 'custom'
}

export function remoteVisionApiBase(endpoint: string): string {
  const normalized = endpoint.trim().replace(/\/+$/, '')
  if (!normalized || /\/v1$/i.test(normalized)) return normalized
  return `${normalized}/v1`
}
