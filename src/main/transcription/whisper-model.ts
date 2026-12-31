// Which downloaded Whisper model a transcription uses: the person's pick, else the best one here.
import fs from 'fs'
import path from 'path'
import { getActiveModal } from '../active-models'
import { modelEntryNames, resolveModelAsset } from '../model-paths'
import { catalogModelsByKind } from '../models/remote-catalog'
import { catalogEngine } from './classify'

/** List downloaded whisper ggml models (filenames) in the user's models dir. */
export function whisperModelFiles(): string[] {
  try {
    return modelEntryNames().filter((f) => /^ggml-.*\.bin$/i.test(f) && resolveModelAsset(f))
  } catch {
    return []
  }
}

/** Resolve the active-transcription pick to a whisper ggml FILENAME, or null when it
 *  isn't a whisper model. The slot may hold a bare ggml filename OR a catalog id (the
 *  Models UI stores the id) - map the id to its primary file. Parakeet ids resolve to
 *  null so their ONNX files are never handed to whisper. */
function activeWhisperFile(chosen: string): string | null {
  if (/ggml-.*\.bin$/i.test(chosen)) return chosen
  const entry = catalogModelsByKind('transcription').find((m) => m.id === chosen)
  // Only whisper entries feed the whisper model path — a Parakeet id (or no match)
  // resolves to null so its ONNX files are never handed to whisper. Classification is
  // the single source of truth in select.catalogEngine, not a local engine check.
  if (!entry || catalogEngine(entry) !== 'whisper') return null
  const primary = (entry.files.find((f) => f.role === 'primary') ?? entry.files[0])?.name
  return primary && /ggml-.*\.bin$/i.test(primary) ? primary : null
}

/** Rank a model filename by capability/size (bigger = more accurate, slower). */
function sizeRank(f: string): number {
  return /large/i.test(f)
    ? 4
    : /medium/i.test(f)
      ? 3
      : /small/i.test(f)
        ? 2
        : /base/i.test(f)
          ? 1
          : 0
}

/** Find the model to use for accurate (final) transcription. Prefers a
 *  MULTILINGUAL model (`.en` models are English-only) and a more capable size. */
export function whisperModel(): string | null {
  try {
    // User-chosen transcription model wins, when it's a whisper ggml file present on disk.
    // (The active-transcription slot is shared with Parakeet, whose ONNX files must never
    // be handed to whisper — hence the ggml guard.)
    const chosen = getActiveModal('transcription')
    const chosenFile = chosen ? activeWhisperFile(chosen) : null
    if (chosenFile) {
      const selected = resolveModelAsset(chosenFile)
      if (selected) return selected
    }
    const files = whisperModelFiles()
    if (!files.length) return null
    const multi = files.filter((f) => !/\.en\.bin$/i.test(f))
    const pool = multi.length ? multi : files
    const pick = [...pool].sort((a, b) => sizeRank(b) - sizeRank(a))[0]! // pool non-empty (files.length checked)
    return resolveModelAsset(pick)
  } catch {
    return null // transient fs/store error → "no model", not a thrown exception
  }
}

/** Smallest available model — used for fast, display-only dictation interim
 *  ticks where latency matters more than accuracy. Respects the user's explicit
 *  transcription model choice (getActiveModal); otherwise picks the smallest. */
export function smallWhisperModel(): string | null {
  try {
    const chosen = getActiveModal('transcription')
    const chosenFile = chosen ? activeWhisperFile(chosen) : null
    if (chosenFile) {
      const selected = resolveModelAsset(chosenFile)
      if (selected) return selected
    }
  } catch {
    /* fall through to size-based pick */
  }
  const files = whisperModelFiles()
  if (!files.length) return null
  const multi = files.filter((f) => !/\.en\.bin$/i.test(f))
  const pool = multi.length ? multi : files
  const pick = [...pool].sort((a, b) => sizeRank(a) - sizeRank(b))[0]! // smallest first; pool non-empty (files.length checked)
  return resolveModelAsset(pick)
}

/** Resolve an opts.model (abs path or filename in modelsDir) to an absolute path. */
export function resolveWhisperModel(model?: string): string | null {
  if (!model) return whisperModel()
  if (path.isAbsolute(model) && fs.existsSync(model)) return model
  const inDir = resolveModelAsset(model)
  if (inDir) return inDir
  return whisperModel()
}
