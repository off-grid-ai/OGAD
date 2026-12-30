import { GenerationFailure } from './generation-failure'
import { nativeBinaryInstalled } from './backend-facts'
import { recordManagedStorageFile } from './managed-storage-files'
import { withStorageDownload } from './model-storage-guard'
// On-device pictures: which model, the person's settings, the queue, and the gallery they are kept in.
// OGAI-E makes them (imagegen/ogai-picture.ts); Core ML and mflux models still have their own helpers.

import path from 'path'
import fs from 'fs'
import { recordAIRequest } from './ai-request-log'
import os from 'os'
import { randomUUID } from 'node:crypto'
import { modalityQueue, IMAGE_JOB, CHAT_JOB } from './modality-queue/queue'
import { llm } from './llm'
import { getSetting } from './database'
import { imageModelTakesReferences, sdImagePackFor } from '@offgrid/models'
import { resolveImageDimensions, type ImageDimensionStore } from '../shared/image-dimensions'
import {
  generatedImageSidecarPath,
  readGeneratedImageSidecar,
  writeGeneratedImageSidecar,
  type GeneratedImageSidecar
} from './imagegen/gallery-sidecar'
import { enhancePrompt } from './imagegen/prompt-enhance'
import type { ManagedRuntime } from './runtime-manager'
import {
  isMfluxModelId,
  mfluxAvailable,
  getMfluxModel,
  runMflux,
  cancelMflux,
  MFLUX_MODELS
} from './mflux'
import { getActiveModal } from './active-models'
import { getActiveRemoteVisionServerForModality } from './vision/remote-vision-server'
import { generateRemoteImage } from './remote-media-runtime'
import { remoteVisionModelId } from '../shared/remote-vision-server'
import { dataDir, modelsDir, requireModelStorage, resourceDirs } from './runtime-env'
import { modelEntryNames, resolveModelAsset } from './model-paths'
import { readDownloaded } from './downloaded-models'
import { defaultImageModelFilename } from './image-default'
import { cancelCoreML, isCoreMLModelDir, runCoreML } from './imagegen/coreml'
import { pictureModelFiles, presentModelFiles } from './imagegen/model-files'
import { drawPicture, freePicture, heldPictureMB, pictureMB } from './imagegen/ogai-picture'
import {
  isImageModelFile,
  hasCheckpointExt,
  stripCheckpointExt,
  ensureCheckpointExt
} from './imagegen/model-filter'
import {
  resolveExistingOwnedEntry,
  resolveExistingOwnedPath,
  resolveOwnedDestination
} from './imagegen/owned-path'
import { IMAGE_CANCELLED_MESSAGE, ImageGenerationLifecycle } from './imagegen/generation-lifecycle'
import {
  type ImageGenerationPipelineUpdateContract,
  type ImageGenerationOutputContract,
  type ImageGenerationRequestContract
} from '../shared/image-generation-contract'

/** All image models on disk: GGUFs, custom .safetensors checkpoints, Core ML dirs. */
export function listImageModels(): string[] {
  const ownedEntries = modelEntryNames()
    .map((name) => ({ name, filePath: resolveModelAsset(name) }))
    .filter((entry): entry is { name: string; filePath: string } => entry.filePath !== null)
  const coreml = ownedEntries.filter((entry) => isCoreMLModelDir(entry.filePath)).map((e) => e.name)
  // A download recorded as an image model counts even when its filename names no known diffusion
  // family: a Hugging Face repo labelled text-to-image is recorded as image whatever its files are called.
  const recordedImages = new Set(
    readDownloaded(modelsDir())
      .filter((model) => model.kind === 'image')
      .map((model) => model.files[0])
      .filter((name): name is string => !!name)
  )
  const checkpoints = ownedEntries
    .filter((entry) => isImageModelFile(entry.name) || recordedImages.has(entry.name))
    .map((e) => e.name)
  // MLX (mflux) models are virtual ids (mlx/…), not files in the models dir.
  // Appended last so the sd-cli default (Z-Image) stays the preferred pick.
  // mflux fetches its own weights from HF on first use (cached in userData).
  const mlx = mfluxAvailable() ? MFLUX_MODELS.map((m) => m.id) : []
  return [...coreml, ...checkpoints, ...mlx]
}

/** All generated images on disk, newest first (excludes step-preview files). */
export function listGeneratedImages(scope?: GeneratedImageScope): {
  path: string
  name: string
  mtime: number
  syncId?: string
  conversationId?: string
  projectId?: string | null
}[] {
  const dir = path.join(dataDir(), 'generated-images')
  try {
    let all = fs
      .readdirSync(dir)
      .filter((f) => /\.(?:png|jpe?g|webp)$/i.test(f) && !f.startsWith('preview-'))
      .flatMap((f) => {
        const ownedImage = resolveExistingOwnedEntry(dir, f)
        if (!ownedImage) return []
        // The sidecar is the one owner of what is known about an image besides its bytes, including
        // the syncId that names it on the mesh. Read through that module so this scan and the sync
        // receiver cannot disagree about the shape.
        const meta = readGeneratedImageSidecar(ownedImage)
        return [
          {
            path: ownedImage,
            name: f,
            mtime: fs.statSync(ownedImage).mtimeMs,
            syncId: meta.syncId,
            conversationId: meta.conversationId,
            projectId: meta.projectId ?? null
          }
        ]
      })
      .sort((a, b) => b.mtime - a.mtime)
    if (scope?.conversationId) all = all.filter((r) => r.conversationId === scope.conversationId)
    else if (scope?.projectId) all = all.filter((r) => r.projectId === scope.projectId)
    return all
  } catch {
    return []
  }
}

/** Delete a generated image from disk. */
export function deleteGeneratedImage(p: string): boolean {
  try {
    const dir = path.join(dataDir(), 'generated-images')
    const ownedImage = resolveExistingOwnedPath(dir, p)
    if (!ownedImage || !/\.(?:png|jpe?g|webp)$/i.test(ownedImage)) return false
    fs.unlinkSync(ownedImage)
    fs.rmSync(generatedImageSidecarPath(ownedImage), { force: true })
    return true
  } catch {
    return false
  }
}

// --- Style-preset thumbnails (bundled release assets; never hotlinked) --------
/** Map of style key -> bundled thumbnail path. */
export function listStyleThumbs(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const resources of resourceDirs()) {
    const directory = path.join(resources, 'style-thumbs')
    try {
      for (const file of fs.readdirSync(directory)) {
        const match = file.match(/^(.+)\.png$/i)
        if (match && !out[match[1]!]) out[match[1]!] = path.join(directory, file)
      }
    } catch {
      /* this resource root does not contain style previews */
    }
  }
  return out
}

// --- LoRA adapters -----------------------------------------------------------
// LoRAs live in userData/models/loras as .safetensors. sd-cli applies them via
// the `--lora-model-dir` flag + `<lora:NAME:WEIGHT>` syntax injected into the
// prompt (NAME = filename without extension). Our checkpoints are quantized, so
// sd-cli auto-selects "at_runtime" apply mode (compatible, slightly slower).
function loraDir(): string {
  return path.join(modelsDir(), 'loras')
}

export interface LoraInfo {
  /** Filename without extension — the NAME used in <lora:NAME:weight>. */
  name: string
  /** Display label (name with separators tidied). */
  label: string
  file: string
  sizeBytes: number
}

/** List installed LoRA adapters. */
export function listLoras(): LoraInfo[] {
  const dir = loraDir()
  const out: LoraInfo[] = []
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!hasCheckpointExt(f)) continue
      const ownedFile = resolveExistingOwnedEntry(dir, f)
      if (!ownedFile) continue
      const name = stripCheckpointExt(f)
      let sizeBytes = 0
      try {
        sizeBytes = fs.statSync(ownedFile).size
      } catch {
        /* ignore */
      }
      out.push({ name, label: name.replace(/[_-]+/g, ' '), file: ownedFile, sizeBytes })
    }
  } catch {
    /* dir doesn't exist yet */
  }
  return out.sort((a, b) => a.label.localeCompare(b.label))
}

/** Absolute path to the LoRA folder (created on demand) — for "reveal in Finder". */
export function ensureLoraDir(): string {
  requireModelStorage()
  const dir = loraDir()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Download a LoRA .safetensors into the LoRA folder (HF resolve URLs, follows redirects). */
export async function downloadLora(
  url: string,
  filename: string,
  onProgress?: (pct: number) => void
): Promise<string> {
  return withStorageDownload(() => downloadLoraInner(url, filename, onProgress))
}

async function downloadLoraInner(
  url: string,
  filename: string,
  onProgress?: (pct: number) => void
): Promise<string> {
  const dir = ensureLoraDir()
  const dest = resolveOwnedDestination(dir, filename)
  if (!dest || !hasCheckpointExt(filename)) throw new Error('Invalid LoRA filename.')
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest
  const res = await fetch(url) // Electron main = Node 18+, follows redirects (HF → CDN)
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`)
  const total = Number(res.headers.get('content-length') || 0)
  const tmp = `${dest}.part`
  const out = fs.createWriteStream(tmp)
  let received = 0
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      out.write(Buffer.from(value))
      received += value.length
      if (total && onProgress) onProgress(Math.round((received / total) * 100))
    }
  } finally {
    await new Promise<void>((r) => out.end(r))
  }
  fs.renameSync(tmp, dest)
  recordManagedStorageFile(modelsDir(), `loras/${filename}`)
  return dest
}

/** Pick a model: the requested filename if present, else prefer the higher-quality v2.1, else any. */
/** The image model an incoming request would actually load (active pick, else the
 *  resolver's default), as a bare filename — or null if none installed. */
/**
 * Whether an image can generate while a chat turn is still running. Only a remote image server
 * can: locally the image job evicts the chat model and waits behind the turn in the queue.
 */
export function imageGenerationRunsBesideChat(): boolean {
  return getActiveRemoteVisionServerForModality('image') !== null
}

export function activeImageModel(): string | null {
  const remote = getActiveRemoteVisionServerForModality('image')
  if (remote) return remoteVisionModelId(remote.id, remote.selectedModel)
  const m = resolveModel()
  return m ? path.basename(m) : null
}

/** Whether the image model a request names (or the active one) takes several reference images.
 *  True when no local model resolves: the job then says what is wrong itself. */
export function imageRequestTakesReferences(model?: string): boolean {
  const resolved = resolveModel(model)
  return !resolved || imageModelTakesReferences(path.basename(resolved))
}

function resolveModel(preferred?: string): string | null {
  const dir = modelsDir()
  if (preferred) {
    const preferredPath = resolveModelAsset(preferred)
    if (preferredPath) return preferredPath
  }
  const sd = listImageModels()
  if (!sd.length) return null
  // User-chosen image model is the default when the caller didn't request one.
  const chosen = getActiveModal('image')
  if (chosen) {
    const chosenPath = resolveModelAsset(chosen)
    if (chosenPath) return chosenPath
    if (sd.includes(chosen)) return path.join(dir, chosen) // mlx/virtual id
  }
  // Smart default: DreamShaper XL v2 Turbo (the versatile default), RAM-aware —
  // a fresh user on <=16GB gets the Light (Q4) quant, >16GB gets the full (Q8).
  // Only when the user hasn't picked (getActiveModal above). Falls through to the
  // generic heuristic below when no DreamShaper quant is installed.
  const dreamshaper = defaultImageModelFilename(sd, os.totalmem() / 1e9)
  if (dreamshaper) return resolveModelAsset(dreamshaper)
  // Preference: FLUX 3 Image Klein > FLUX.2 klein > Juggernaut XL v9 (default photoreal) >
  // Z-Image-Turbo > SDXL-Lightning > SDXL > SD 2.1 > anything else.
  const flux =
    sd.find((f) => sdImagePackFor(f)?.family === 'flux3-klein') ??
    sd.find((f) => sdImagePackFor(f)?.family === 'flux2-klein')
  const juggernaut = sd.find((f) => /juggernaut/i.test(f))
  const zimage = sd.find((f) => /z[-_]?image/i.test(f))
  const lightning = sd.find((f) => /lightning/i.test(f))
  const xl = sd.find((f) => /sdxl|xl/i.test(f))
  const v21 = sd.find((f) => /v2-1|v2\.1/i.test(f))
  const pick = flux ?? juggernaut ?? zimage ?? lightning ?? xl ?? v21 ?? sd[0]!
  return resolveModelAsset(pick) ?? (pick.startsWith('mlx/') ? path.join(dir, pick) : null) // sd.length checked above
}

/** Whether image generation is usable right now (binary + at least one model). */
export function imageGenStatus(): {
  available: boolean
  models: string[]
  active: string | null
  reason?: string
} {
  const remote = getActiveRemoteVisionServerForModality('image')
  if (remote) {
    const id = remoteVisionModelId(remote.id, remote.selectedModel)
    return { available: true, models: [id], active: id }
  }
  const models = listImageModels()
  // The model an incoming request would actually load (the user's active pick,
  // else the resolver default) — so the composer can default its picker to it and
  // match the Active-models panel, instead of guessing from a name heuristic (which
  // used to land on the parked Core ML model).
  const active = activeImageModel()
  // Available if EITHER runtime is usable: OGAI-E's picture engine (with a model) or MLX/mflux.
  if (!nativeBinaryInstalled('image', 'sd-server') && !mfluxAvailable())
    return { available: false, models, active, reason: 'no image runtime found' }
  if (!models.length)
    return { available: false, models, active, reason: 'no image model installed' }
  return { available: true, models, active }
}

export type ImageGenParams = ImageGenerationRequestContract

export type ImageGenOutput = ImageGenerationOutputContract

/** Native runtimes receive the final prompt as input. The wrapper adds it to their output once. */
type NativeImageGenOutput = Omit<ImageGenOutput, 'prompt'>

interface ImageGenProgress {
  step: number
  total: number
  secPerStep: number
  // sd-cli prints an "N/N - Xs/it" sequence for the denoising loop AND again for
  // the VAE-tiling decode. Tag which one so the UI shows "Decoding" instead of a
  // confusing second 0→N count.
  phase?: 'sampling' | 'decoding'
}

/** Which chat or project to narrow the gallery to. A filter, not the facts about an image. */
export interface GeneratedImageScope {
  conversationId?: string
  projectId?: string | null
}

/** Persist the chat/project owner beside a generated image.
 *
 * The image service owns this metadata because listing, filtering, deletion, and
 * export all depend on the same file boundary. Callers should not manufacture
 * sidecars themselves.
 */
export function saveGeneratedImageScope(imagePath: string, facts: GeneratedImageSidecar): void {
  const dir = path.join(dataDir(), 'generated-images')
  const ownedImage = resolveExistingOwnedPath(dir, imagePath)
  if (!ownedImage || !/\.(?:png|jpe?g|webp)$/i.test(ownedImage)) {
    throw new Error('Generated image is outside the app image library.')
  }

  // Merged by the sidecar owner, not replaced here. The scope is saved AFTER the image has been
  // given its mesh identity, and the write this replaced dropped that identity on every save.
  writeGeneratedImageSidecar(ownedImage, facts)
}

/**
 * Keep the app's own copy of the image a generation was based on.
 *
 * The user picks an init image from their own disk, and nothing kept it: the path was handed to the
 * generator, used, and forgotten. So the moment that file moved or was deleted there was no record of
 * what an img2img turn was made from - "convert this into light mode" with nothing to show for the
 * thing being converted.
 *
 * Copies live in a `sources` subdirectory so the gallery scan, which reads PNG files in the directory
 * itself, does not list an input as though the user had generated it. Returns the copy's path, or null
 * when the source cannot be read - a generation is not worth failing over its provenance.
 */
export function preserveGeneratedImageSource(syncId: string, sourcePath: string): string | null {
  try {
    const directory = path.join(dataDir(), 'generated-images', 'sources')
    fs.mkdirSync(directory, { recursive: true })
    const extension = path.extname(sourcePath).toLowerCase() || '.png'
    const kept = path.join(directory, `${syncId}${extension}`)
    const temporary = `${kept}.part`
    try {
      fs.copyFileSync(sourcePath, temporary)
      fs.renameSync(temporary, kept)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
    return kept
  } catch (error) {
    console.error(
      `[imagegen] could not keep the init image: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
    return null
  }
}

/** Copy one app-owned generated image to a user-selected destination.
 *
 * The copy is promoted atomically so a full destination volume cannot replace
 * an existing export with truncated bytes.
 */
export async function exportGeneratedImage(imagePath: string, destination: string): Promise<void> {
  const dir = path.join(dataDir(), 'generated-images')
  const ownedImage = resolveExistingOwnedPath(dir, imagePath)
  if (!ownedImage || !/\.(?:png|jpe?g|webp)$/i.test(ownedImage)) {
    throw new Error('Generated image is outside the app image library.')
  }

  const temporaryDestination = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${String(process.pid)}.${String(Date.now())}.tmp`
  )
  try {
    await fs.promises.copyFile(ownedImage, temporaryDestination)
    await fs.promises.rename(temporaryDestination, destination)
  } finally {
    await fs.promises.rm(temporaryDestination, { force: true })
  }
}

let remoteAbort: AbortController | null = null
/** The picture OGAI-E is making. */
let drawing: AbortController | null = null
const generationLifecycle = new ImageGenerationLifecycle()

function stopRuntimes(): void {
  cancelMflux()
  cancelCoreML()
  drawing?.abort()
}

/** Stop an in-progress generation. Returns true if one was running. */
export function cancelImageGen(): boolean {
  if (remoteAbort) {
    remoteAbort.abort()
    return true
  }
  // The lifecycle first: it also covers the moments before an engine is running.
  const was = generationLifecycle.cancel()
  stopRuntimes()
  return was
}

/** What the image engine will hold once the given (or chosen) model is loaded, in MB. Undefined when there is no file
 *  to measure (no model, or an mlx/ ID, a virtual path): the job then takes the unconditional eviction instead of being
 *  planned as if it needed no memory. */
export function expectedImageResidentMB(preferred?: string): number | undefined {
  const model = resolveModel(preferred)
  if (!model || isCoreMLModelDir(model)) return undefined
  return pictureMB(presentModelFiles(model)) || undefined
}

/**
 * Public entry: run image generation through the ModalityQueue so the image model
 * can't be resident alongside the chat model on unified memory. `evicts: ['llm']`
 * frees the llama-server before generation starts — the exact guard the old inline
 * llm.pause() did, now owned by the queue (see modality-queue/queue.ts). When the
 * queue is disabled it just runs immediately (prior concurrent behavior).
 */
export async function generateImage(
  params: ImageGenParams,
  onUpdate?: (update: ImageGenerationPipelineUpdateContract) => void,
  signal?: AbortSignal,
  /** `countAsGeneration: false` runs the job but leaves it out of usage statistics, for an image
   *  that is part of another feature (a Studio key still). */
  options: { countAsGeneration?: boolean } = {}
): Promise<ImageGenOutput> {
  return recordAIRequest(
    {
      modality: 'image',
      source: 'Image generation',
      model: params.model,
      request: params,
      ...(options.countAsGeneration === false ? { countAsGeneration: false } : {}),
      isCancelled: (error) => error instanceof Error && error.message === IMAGE_CANCELLED_MESSAGE
    },
    async (log) => {
      if (signal?.aborted) throw new GenerationFailure('cancelled', IMAGE_CANCELLED_MESSAGE)
      // Prompt enhancement runs FIRST, while the chat model is still resident — the
      // image job below evicts the LLM, so the text pass must precede it. Gated by a
      // setting; failure/timeout silently keeps the original prompt.
      const enhanced = await maybeEnhancePrompt(
        params.prompt,
        onUpdate,
        params.enhancePrompt,
        params.referenceImages ?? (params.initImage ? [params.initImage] : [])
      )
      if (signal?.aborted) throw new GenerationFailure('cancelled', IMAGE_CANCELLED_MESSAGE)
      const remote = getActiveRemoteVisionServerForModality('image')
      const remoteId = remote ? remoteVisionModelId(remote.id, remote.selectedModel) : null
      if (
        remote &&
        (!params.model || params.model === remote.selectedModel || params.model === remoteId)
      ) {
        if (remoteAbort)
          throw new GenerationFailure(
            'busy',
            'An image is already generating — please wait for it to finish.'
          )
        if ((params.referenceImages?.length ?? 0) > 1)
          throw Object.assign(
            new Error('The remote image model uses one reference image. Send one.'),
            { status: 400 }
          )
        const stored = getSetting<ImageDimensionStore>('imageParams', {})
        const remoteParameters = resolveImageDimensions(
          { id: remoteId!, name: remote.selectedModel },
          stored
        )
        const effectiveRemote = {
          ...params,
          width: params.width ?? remoteParameters.width,
          height: params.height ?? remoteParameters.height,
          steps: params.steps ?? remoteParameters.steps,
          cfgScale: params.cfgScale ?? remoteParameters.cfgScale
        }
        log.update({ effectiveRequest: effectiveRemote, model: remote.selectedModel })
        const controller = new AbortController()
        const abort = (): void => controller.abort()
        signal?.addEventListener('abort', abort, { once: true })
        remoteAbort = controller
        onUpdate?.({ stage: 'preparing', enhancedPrompt: enhanced })
        try {
          const result = await generateRemoteImage(
            remote,
            enhanced,
            effectiveRemote.width,
            effectiveRemote.height,
            params.allowUnsafeMemoryOverride === true,
            controller.signal,
            params.initImage,
            effectiveRemote
          )
          if (signal?.aborted) throw new GenerationFailure('cancelled', IMAGE_CANCELLED_MESSAGE)
          const extension =
            result.mime === 'image/jpeg' ? 'jpg' : result.mime === 'image/webp' ? 'webp' : 'png'
          const directory = path.join(dataDir(), 'generated-images')
          await fs.promises.mkdir(directory, { recursive: true })
          const outputPath = path.join(
            directory,
            `remote-${Date.now()}-${randomUUID()}.${extension}`
          )
          await fs.promises.writeFile(outputPath, result.bytes)
          return {
            dataUrl: `data:${result.mime};base64,${result.bytes.toString('base64')}`,
            path: outputPath,
            seed: params.seed ?? -1,
            model:
              remote.modelCatalog?.find(
                (model) => model.id === remote.selectedModel && model.kind === 'image'
              )?.name ?? remote.selectedModel,
            prompt: enhanced,
            computeBackend: 'Remote'
          }
        } finally {
          signal?.removeEventListener('abort', abort)
          remoteAbort = null
        }
      }
      const selectedModel = params.model ?? activeImageModel()
      const modelParameters = selectedModel
        ? resolveImageDimensions(
            { id: selectedModel },
            getSetting<ImageDimensionStore>('imageParams', {})
          )
        : null
      const effective = {
        ...params,
        prompt: enhanced,
        steps: params.steps ?? modelParameters?.steps,
        cfgScale: params.cfgScale ?? modelParameters?.cfgScale,
        // The selected model size is authoritative for both txt2img and img2img.
        // Only fall back to source dimensions when no model size can be resolved.
        width: params.width ?? modelParameters?.width,
        height: params.height ?? modelParameters?.height
      }
      log.update({ effectiveRequest: effective, model: selectedModel ?? undefined })
      onUpdate?.({ stage: 'preparing', enhancedPrompt: enhanced })
      const progressObserver = onUpdate
        ? (progress: ImageGenProgress & { preview?: string }) =>
            onUpdate({
              stage: progress.phase === 'decoding' ? 'decoding' : 'generating',
              progress
            })
        : undefined
      // The queue evicts 'llm' before this runs AND re-warms it (mode-aware) when the
      // job finishes — so the image path no longer touches llm.pause/resume itself.
      const expectedMB = expectedImageResidentMB(effective.model)
      const output = await modalityQueue.run(
        expectedMB === undefined ? IMAGE_JOB : { ...IMAGE_JOB, uses: { id: 'image', expectedMB } },
        () => runImageGen(effective, progressObserver, signal)
      )
      return {
        ...output,
        prompt: effective.prompt,
        width: effective.width,
        height: effective.height,
        steps: effective.steps,
        cfgScale: effective.cfgScale
      }
    }
  )
}

/** Expand the user's prompt into a richer generation prompt via the local text
 *  model, when `enhanceImagePrompts` is on. Runs through the queue as a foreground
 *  text job (tier 2, evicts a resident image server) so it's serialized with chat.
 *  Any failure returns the original prompt unchanged — enhancement is best-effort. */
export async function maybeEnhancePrompt(
  prompt: string,
  onUpdate?: (update: ImageGenerationPipelineUpdateContract) => void,
  requestOverride?: boolean,
  referenceImages: string[] = []
): Promise<string> {
  // On when the person turned it on; skipped, not stuck, when there is no text model to run it.
  const enabled = (requestOverride ?? getSetting('enhanceImagePrompts', true)) && llm.hasTextModel()
  if (enabled) onUpdate?.({ stage: 'enhancing', enhancedPrompt: '' })
  let streamed = ''
  return enhancePrompt(prompt, {
    enabled,
    hasReferenceImage: referenceImages.length > 0,
    onText: (text) => {
      streamed += text
      onUpdate?.({ stage: 'enhancing', enhancedPrompt: streamed })
    },
    // Foreground text job (tier 2, evicts a resident image server), serialized with
    // chat. Runs while the chat model is still resident — the image job evicts it after.
    chat: (instruction, onText) =>
      modalityQueue.run(CHAT_JOB, () =>
        llm
          .chatStream(
            instruction,
            referenceImages,
            (text, kind) => {
              if (kind === 'content') onText(text)
            },
            { temperature: 0.7, thinking: false },
            // Leave enough room for a reasoning model to return the enhanced prompt, while
            // keeping this background step bounded independently of the user's chat setting.
            2_048,
            60_000
          )
          .then((result) => result.content)
      )
  })
}

async function runImageGen(
  params: ImageGenParams,
  onProgress?: (p: ImageGenProgress & { preview?: string }) => void,
  signal?: AbortSignal
): Promise<NativeImageGenOutput> {
  if (signal?.aborted) throw new GenerationFailure('cancelled', IMAGE_CANCELLED_MESSAGE)
  if (generationLifecycle.isRunning()) {
    throw new GenerationFailure(
      'busy',
      'An image is already generating — please wait for it to finish.'
    )
  }
  if (!params.prompt.trim()) throw new Error('A prompt is required.')
  // --- MLX / mflux runtime branch (FLUX / Z-Image with native LoRA) ----------
  // Self-contained: reuses the single-flight guard; the LLM is already evicted by the
  // queue (evicts: ['llm']) before we get here, then delegates the spawn to the mflux
  // module. Returns before the sd-cli path.
  if (isMfluxModelId(params.model)) {
    if (params.initImage) {
      throw new Error(
        'The selected MLX image model does not support image editing. Select a local image model that supports an init image.'
      )
    }
    const def = getMfluxModel(params.model)!
    const outDir = path.join(dataDir(), 'generated-images')
    fs.mkdirSync(outDir, { recursive: true })
    const outPath = path.join(outDir, `img-${String(Date.now())}.png`)
    generationLifecycle.start(signal, stopRuntimes)
    // Give the OS a moment to reclaim the freed LLM pages before the image load spike.
    try {
      await generationLifecycle.waitForMemoryReclaim()
      await runMflux(
        {
          prompt: params.prompt,
          model: params.model!,
          width: params.width,
          height: params.height,
          steps: params.steps,
          seed: params.seed,
          // mflux --lora-paths wants a full path or HF repo (not a bare name like
          // sd-cli's --lora-model-dir). Resolve a bare filename to the loras dir;
          // pass absolute paths and HF repo ids (contain '/') through unchanged.
          loras: (params.loras ?? []).map((l) => {
            if (path.isAbsolute(l.name) || l.name.includes('/')) return l
            const local = resolveExistingOwnedEntry(loraDir(), ensureCheckpointExt(l.name))
            return local ? { ...l, name: local } : l
          })
        },
        outPath,
        (p) => onProgress?.({ step: p.step, total: p.total, secPerStep: p.secPerStep })
      )
      if (!fs.existsSync(outPath)) throw new Error('MLX generation produced no output file.')
      const b64 = fs.readFileSync(outPath).toString('base64')
      return {
        dataUrl: `data:image/png;base64,${b64}`,
        path: outPath,
        seed: params.seed ?? -1,
        model: def.label,
        computeBackend: 'MLX runtime (device unknown)'
      }
    } finally {
      generationLifecycle.finish()
      // LLM warm-back-up happens once in the generateImage() wrapper's finally.
    }
  }

  // img2img: if the caller didn't pin a size, match the init image's dimensions
  // (rounded to /64). Avoids silently upscaling a 512px input to the model's 1024
  // default — which is much slower and can blow past client timeouts.
  if (params.initImage && (!params.width || !params.height)) {
    try {
      const sharp = (await import('sharp')).default
      const meta = await sharp(params.initImage).metadata()
      if (meta.width && meta.height) {
        const r64 = (n: number): number => Math.max(256, Math.min(2048, Math.round(n / 64) * 64))
        params.width = params.width ?? r64(meta.width)
        params.height = params.height ?? r64(meta.height)
      }
    } catch {
      /* fall back to model defaults */
    }
  }

  const model = resolveModel(params.model)
  if (!model) throw new Error('No image model installed. Download one from Models.')
  const base = path.basename(model)
  const seed = params.seed ?? -1
  const outDir = path.join(dataDir(), 'generated-images')
  const outPath = path.join(outDir, `img-${String(Date.now())}.png`)
  const coreml = isCoreMLModelDir(model)
  if (coreml && params.initImage)
    throw new Error(
      'The selected Core ML image model does not support image editing. Select a local image model that supports an init image.'
    )
  const editing = Boolean(params.initImage ?? params.referenceImages?.length)
  const files = coreml ? null : pictureModelFiles(model, editing, listImageModels)

  const controller = new AbortController()
  generationLifecycle.start(signal, stopRuntimes)
  drawing = controller
  try {
    await fs.promises.mkdir(outDir, { recursive: true })
    if (!files) {
      // Give the OS a moment to reclaim the freed chat model before this one's load spike.
      await generationLifecycle.waitForMemoryReclaim()
      const { prompt, steps, negativePrompt } = params
      const made = await runCoreML(
        { model, prompt, outPath, steps, seed, negativePrompt },
        onProgress
      )
      generationLifecycle.throwIfCancelled()
      const png = await fs.promises.readFile(outPath)
      return {
        dataUrl: `data:image/png;base64,${png.toString('base64')}`,
        path: outPath,
        seed: made.seed,
        model: base,
        computeBackend: 'Core ML runtime (device unknown)'
      }
    }
    const made = await drawPicture(
      files,
      params,
      loraFiles(params.loras),
      controller.signal,
      onProgress
    )
    generationLifecycle.throwIfCancelled()
    await fs.promises.writeFile(outPath, made.png)
    return {
      dataUrl: `data:image/png;base64,${made.png.toString('base64')}`,
      path: outPath,
      seed: made.seed,
      model: base,
      computeBackend: made.chip
    }
  } catch (error) {
    // Whatever a stopped engine says, the person pressed Stop.
    generationLifecycle.throwIfCancelled()
    throw error
  } finally {
    generationLifecycle.finish()
    drawing = null
  }
}

/** The LoRA files a request names, from the LoRA library. */
function loraFiles(loras: ImageGenParams['loras'] = []): { path: string; weight: number }[] {
  return loras
    .filter(({ name, weight }) => name && Number.isFinite(weight))
    .map(({ name, weight }) => {
      const file = resolveExistingOwnedEntry(loraDir(), ensureCheckpointExt(name))
      if (!file) throw new Error(`The LoRA "${name}" is not on this computer.`)
      return { path: file, weight }
    })
}

/** Image generation as a ManagedRuntime for the shared residency seam. OGAI-E holds the model between pictures, and
 *  loads it again on the next one. */
export const imageRuntime: ManagedRuntime = {
  modality: 'image',
  footprintMB: heldPictureMB,
  expectedMB: () => expectedImageResidentMB() ?? 0,
  evict: freePicture,
  // Nothing to clear: the next picture loads the model again.
  release: () => undefined
}
