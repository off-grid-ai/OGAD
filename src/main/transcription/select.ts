// Which speech model hears a recording. All of them run through OGAI-E. Whisper is the default and the terminal
// fallback. The opt-in ones degrade to it when their runtime or model isn't installed, and hand a recording to
// it when they fail on it (the person is told), so a missing or failing engine never breaks dictation or
// file transcription:
//   - 'parakeet'  — NVIDIA Parakeet.
//   - 'qwen3-asr' — Qwen3-ASR.
// Everything that turns audio into text depends on this seam, never on a concrete
// engine module: adding an engine is a new entry here + a new TranscriptionService.
import type { TranscriptionService, TranscribeOptions } from './types'
import {
  freeTranscription,
  parakeetTranscription as parakeet,
  qwen3AsrTranscription as qwen3Asr,
  transcriptionMB,
  whisperTranscription as whisper
} from './ogai-transcription'
import { reportTranscriptionFallback } from './fallback-notice'
import { getActiveModal } from '../active-models'
import { modelDisplayName } from '@offgrid/models'
import { catalogModelsByKind } from '../models/remote-catalog'
import {
  needsMultilingualSpeech,
  transcriptionLanguages,
  type SpeechLanguage
} from '@offgrid/speech'
import type { ManagedRuntime } from '../runtime-manager'
import { getSetting } from '../database'
import { getActiveRemoteVisionServerForModality } from '../vision/remote-vision-server'
import { remoteVisionModelId } from '../../shared/remote-vision-server'
import { transcribeRemoteAudio } from '../remote-media-runtime'
import { recordAIRequest } from '../ai-request-log'
// The pure engine classifiers live in a LEAF module (classify.ts) so the CLIs can import
// them without forming a load-time cycle back through select (which reads the CLI
// singletons at module scope). Re-exported here so existing importers/tests keep working.
import { catalogEngine, modelsByEngine, type CatalogTranscriptionEngine } from './classify'
export { catalogEngine, modelsByEngine, type CatalogTranscriptionEngine }

export type TranscriptionEngine = 'whisper' | 'parakeet' | 'qwen3-asr'

interface Services {
  whisper: TranscriptionService
  parakeet: TranscriptionService
  qwen3Asr: TranscriptionService
}

/** The opt-in engines that hand a recording to Whisper when they fail on it. */
type FallbackEngine = 'parakeet' | 'qwen3-asr'

/**
 * An opt-in engine that, when it fails on a recording (not when the caller cancels), says so and
 * lets Whisper transcribe it instead, if a Whisper model is installed. Otherwise the error stands.
 */
export function withWhisperFallback(
  primary: TranscriptionService,
  engine: FallbackEngine,
  whisperService: TranscriptionService,
  report: (notice: { engine: FallbackEngine; reason: string }) => void = reportTranscriptionFallback
): TranscriptionService {
  return {
    isAvailable: () => primary.isAvailable(),
    transcribe: async (input, opts) => {
      try {
        return await primary.transcribe(input, opts)
      } catch (error) {
        if (opts?.signal?.aborted || !whisperService.isAvailable()) throw error
        console.error(`[transcription] ${engine} failed; Whisper transcribes instead`, error)
        report({ engine, reason: error instanceof Error ? error.message : String(error) })
        return whisperService.transcribe(input, opts)
      }
    }
  }
}

/**
 * Pick the engine to use. Pure: takes the candidate services so the fallback logic is
 * testable without touching disk. An opt-in engine is honored only when available;
 * anything else (including an opt-in engine whose runtime isn't installed) resolves to whisper.
 */
export function pickTranscription(
  engine: TranscriptionEngine,
  services: Services
): { service: TranscriptionService; engine: TranscriptionEngine; fellBack: boolean } {
  if (engine === 'parakeet' || engine === 'qwen3-asr') {
    const primary = engine === 'parakeet' ? services.parakeet : services.qwen3Asr
    if (primary.isAvailable())
      return {
        service: withWhisperFallback(primary, engine, services.whisper),
        engine,
        fellBack: false
      }
    return { service: services.whisper, engine: 'whisper', fellBack: true }
  }
  return { service: services.whisper, engine: 'whisper', fellBack: false }
}

const ALL: Services = { whisper, parakeet, qwen3Asr }

/** The engine for a choice, with the Whisper fallback, against the services this app runs. */
function resolveTranscription(engine: TranscriptionEngine): ReturnType<typeof pickTranscription> {
  return pickTranscription(engine, ALL)
}

/** Resolve the real singleton for an engine, with the whisper fallback wired in. */
export function getTranscription(engine: TranscriptionEngine = 'whisper'): TranscriptionService {
  return resolveTranscription(engine).service
}

/**
 * The engine implied by the user's active transcription model. Pure: takes the active
 * value + catalog entries so it's testable. Core call sites (voice:transcribe, RAG audio)
 * have no pro dictation settings to read, so the active model's catalog `engine` field is
 * the single source of truth for which engine they should use. The active value may be a
 * catalog id or a primary filename — match either.
 */
export function engineForActiveModel(
  active: string | null,
  // engine is the raw catalog field (a free string, only 'parakeet' is meaningful) - not the
  // resolved TranscriptionEngine union. catalogEngine() narrows it. Typed to match what the
  // live catalog (catalogModelsByKind('transcription')) actually provides.
  entries: Array<{ id: string; engine?: string; files: Array<{ name: string }> }>
): TranscriptionEngine {
  if (!active) return 'whisper'
  const entry = entries.find((e) => e.id === active || e.files.some((f) => f.name === active))
  return catalogEngine(entry)
}

/** Reads one persisted user preference. The app supplies the real settings table; a caller
 *  that has no database (and no preference to honor) supplies its own reader instead of
 *  dragging the native DB module into a path that only turns audio into text. */
export type TranscriptionSettingReader = (key: string, fallback: string) => string

/**
 * The dictation language before the model's limits: the person's pick (Settings → Transcription), else
 * the app language. An English app keeps auto-detect, as before speech followed the app language.
 */
export function sttLanguageSetting(readSetting: TranscriptionSettingReader = getSetting): string {
  const picked = readSetting('sttLanguage', '')
  if (picked) return picked
  const app = readSetting('appLanguage', 'en')
  return needsMultilingualSpeech(app) ? app : 'auto'
}

/**
 * Resolve the transcription service implied by the active model choice, honoring the
 * whisper fallback when Parakeet isn't installed. This is what core, engine-agnostic
 * paths (generic mic transcription, file/RAG ingestion) call so a Parakeet selection is
 * actually used instead of always running whisper.
 *
 * The language preference arrives through `readSetting` rather than a hardwired import: the
 * active engine comes from the filesystem and the catalog, so this seam otherwise needs no
 * database at all, and coupling it to one made every caller — including a runner that cannot
 * load the native DB module — pay for a single string lookup.
 */
export function getActiveTranscription(
  readSetting: TranscriptionSettingReader = getSetting
): TranscriptionService {
  const remote = getActiveRemoteVisionServerForModality('transcription')
  if (remote) {
    return {
      isAvailable: () => true,
      transcribe: (input, options) =>
        recordAIRequest(
          {
            modality: 'stt',
            source: 'Remote transcription',
            model: remote.selectedModel,
            backend: 'Remote',
            request: { ...input, ...options },
            signal: options?.signal
          },
          async (log) => {
            await log.inputFile(input.path)
            return transcribeRemoteAudio(
              remote,
              input.path,
              options?.language ?? sttLanguageSetting(readSetting),
              options?.signal
            )
          }
        )
    }
  }
  return getLocalTranscription(readSetting)
}

/**
 * This machine's transcriber, never a remote server. For audio that must not leave the device
 * whatever the user picked for transcription: features that listen all the time.
 */
export function getLocalTranscription(
  readSetting: TranscriptionSettingReader = getSetting
): TranscriptionService {
  const active = getActiveModal('transcription')
  const engine = engineForActiveModel(active, catalogModelsByKind('transcription'))
  const language = resolveConfiguredTranscriptionLanguage(
    sttLanguageSetting(readSetting),
    transcriptionLanguages(engine, active)
  )
  return withConfiguredTranscriptionLanguage(getTranscription(engine), language)
}

/** Apply the user's language hint at the shared transcription seam. An explicit
 *  call-site hint still wins, so specialized import flows can override it. */
export function withConfiguredTranscriptionLanguage(
  service: TranscriptionService,
  language: string
): TranscriptionService {
  return {
    isAvailable: () => service.isAvailable(),
    transcribe: (input: { path: string }, opts?: TranscribeOptions) =>
      service.transcribe(input, { language, ...opts })
  }
}

/** Keep a stored language only while the active engine/model supports it. */
export function resolveConfiguredTranscriptionLanguage(
  configuredLanguage: string,
  languages: readonly SpeechLanguage[]
): string {
  return languages.some((candidate) => candidate.code === configuredLanguage)
    ? configuredLanguage
    : (languages[0]?.code ?? 'auto')
}

export function transcriptionActiveInfo(
  info: ReturnType<typeof getActiveTranscriptionInfo>,
  installed: readonly InstalledTranscriptionEntry[],
  configuredLanguage: string
): ReturnType<typeof getActiveTranscriptionInfo> & {
  language: string
  languages: readonly SpeechLanguage[]
  options: ReturnType<typeof transcriptionModelOptions>
  /** The option that is active, matched by id or file name, so a picker never compares raw ids. */
  selectedId: string | null
} {
  const activeEntry = installed.find((entry) => transcriptionEntryMatches(entry, info.modelId))
  const languages = transcriptionLanguages(
    info.engine === 'remote' ? 'whisper' : info.engine,
    activeEntry?.familyId ?? info.modelId
  )
  const options = transcriptionModelOptions(info.modelId, installed)
  return {
    ...info,
    // The installed entry carries the desktop catalog's name, which the shared catalog may lack.
    ...(activeEntry?.name && info.engine !== 'remote'
      ? { label: `${ENGINE_LABEL[info.engine]} · ${activeEntry.name}` }
      : {}),
    language: resolveConfiguredTranscriptionLanguage(configuredLanguage, languages),
    languages,
    options,
    selectedId: options.find((option) => option.active)?.id ?? null
  }
}

/** The engine actually used for a requested one, after the whisper fallback. Single
 *  source of truth for labeling a recording so provenance matches what really ran
 *  (e.g. a Parakeet request labels 'whisper' when Parakeet isn't installed). */
export function effectiveEngine(engine: TranscriptionEngine): TranscriptionEngine {
  return resolveTranscription(engine).engine
}

export interface ActiveTranscriptionInfo {
  /** The engine that actually runs (after the whisper fallback). */
  engine: TranscriptionEngine | 'remote'
  /** The active transcription model id/filename, or null when none is explicitly selected. */
  modelId: string | null
  /** Human-readable provenance, e.g. "Whisper · Whisper Medium". */
  label: string
}

const ENGINE_LABEL: Record<TranscriptionEngine, string> = {
  whisper: 'Whisper',
  parakeet: 'Parakeet',
  'qwen3-asr': 'Qwen3-ASR'
}

/** Pure provenance label for an ALREADY-resolved engine + active model choice. Kept pure
 *  (no disk) so it is unit-testable; the live read below supplies the effective engine.
 *  Single source of truth for any surface that shows "which model transcribed this" — never
 *  re-derive the engine/model decision in the renderer. */
export function transcriptionProvenance(
  engine: TranscriptionEngine,
  active: string | null,
  entries: Array<{ id: string; name?: string; files: Array<{ name: string }> }>
): ActiveTranscriptionInfo {
  const entry = active
    ? entries.find((e) => e.id === active || e.files.some((f) => f.name === active))
    : undefined
  const modelLabel = entry?.name ?? modelDisplayName(active, { catalog: entries }) ?? 'built-in'
  return { engine, modelId: active, label: `${ENGINE_LABEL[engine]} · ${modelLabel}` }
}

/** Live provenance: the engine that would actually run for the active model, plus a display
 *  label. Read from the same active-model source of truth the transcription path uses. */
export function getActiveTranscriptionInfo(): ActiveTranscriptionInfo {
  const remote = getActiveRemoteVisionServerForModality('transcription')
  if (remote)
    return {
      engine: 'remote',
      modelId: remoteVisionModelId(remote.id, remote.selectedModel),
      label: `Remote · ${modelDisplayName(remoteVisionModelId(remote.id, remote.selectedModel), {
        remote: [{ serverId: remote.id, models: remote.modelCatalog ?? [] }]
      })}`
    }
  const active = getActiveModal('transcription')
  const entries = catalogModelsByKind('transcription')
  const engine = effectiveEngine(engineForActiveModel(active, entries))
  return transcriptionProvenance(engine, active, entries)
}

export interface TranscriptionModelOption {
  /** Catalog id to activate, or null for the built-in whisper default (no explicit selection). */
  id: string | null
  name: string
  active: boolean
}

export interface InstalledTranscriptionEntry {
  id: string
  familyId?: string
  name?: string
  files: Array<{ name: string }>
}

function transcriptionEntryMatches(
  entry: InstalledTranscriptionEntry,
  active: string | null
): boolean {
  return (
    active != null &&
    (entry.id === active ||
      entry.familyId === active ||
      entry.files.some((file) => file.name === active))
  )
}

/** Pure: the switchable transcription models for a picker — the built-in whisper default plus
 *  every INSTALLED transcription catalog model — with the active one flagged. Matches the active
 *  value by catalog id OR primary filename (active-models stores either). Selecting an option
 *  goes through the existing setActiveModalModel('transcription', id) — this only lists. */
export function transcriptionModelOptions(
  active: string | null,
  installed: readonly InstalledTranscriptionEntry[]
): TranscriptionModelOption[] {
  const hasInstalledActive = installed.some((entry) => transcriptionEntryMatches(entry, active))
  return [
    { id: null, name: 'Whisper (built-in)', active: active == null || !hasInstalledActive },
    ...installed.map((e) => ({
      id: e.id,
      name: e.name ?? modelDisplayName(e.id) ?? e.id,
      active: transcriptionEntryMatches(e, active)
    }))
  ]
}

/** Is the Parakeet runtime installed (binary + model present)? */
export function parakeetAvailable(): boolean {
  return parakeet.isAvailable()
}

/** Speech to text as the shared memory planner sees it. Its models load again on the next transcription. */
export const sttRuntime: ManagedRuntime = {
  modality: 'stt',
  footprintMB: transcriptionMB,
  evict: freeTranscription,
  release: freeTranscription
}

/** The Transcription settings tab's view: active model, language, and choices. Shared by the
 *  desktop's own Settings (IPC transcription:active-info) and a paired browser's. */
export async function readTranscriptionInfo(): Promise<
  ReturnType<typeof transcriptionActiveInfo> & { modelReady: boolean }
> {
  const { getCatalog } = await import('../models-manager')
  const { getSetting } = await import('../database')
  const catalog = await getCatalog()
  const installed = (
    catalog.models as Array<{
      id: string
      familyId?: string
      name?: string
      kind?: string
      downloaded?: boolean
      files?: Array<{ name: string; downloaded?: boolean }>
    }>
  ).filter(
    (model) =>
      model.kind === 'transcription' &&
      (model.downloaded === true || model.files?.every((file) => file.downloaded === true))
  )
  const info = transcriptionActiveInfo(
    getActiveTranscriptionInfo(),
    installed.map((model) => ({
      id: model.id,
      familyId: model.familyId,
      name: model.name,
      files: model.files ?? []
    })),
    sttLanguageSetting(getSetting)
  )
  // The built-in Whisper entry is always listed; whether speech can become text depends on a model
  // file being there (or a remote server doing it).
  const { whisperModel } = await import('./whisper-model')
  const modelReady = info.engine === 'remote' || installed.length > 0 || whisperModel() != null
  return { ...info, modelReady }
}
