import { GenerationFailure } from './generation-failure'
import { nativeBinaryInstalled } from './backend-facts'
import { recordManagedStorageFile } from './managed-storage-files'
import { withStorageDownload } from './model-storage-guard'
import { beginRuntimeBackend } from './runtime-backends'
// On-device image generation via stable-diffusion.cpp (the bundled `sd-cli`).
// Mirrors the llm.ts pattern: resolve the binary from resources/bin, pick a
// Stable Diffusion model from the userData models dir, spawn one-shot txt2img/
// img2img, persist the PNG under userData/generated-images, return a data URL.

import { spawn, type ChildProcess } from 'child_process'
import path from 'path'
import fs from 'fs'
import { currentAIRequest, errorText, recordAIRequest } from './ai-request-log'
import os from 'os'
import { usableCpuCount } from './cpu-cores'
import { randomUUID } from 'node:crypto'
import { modalityQueue, IMAGE_JOB, CHAT_JOB } from './modality-queue/queue'
import { getResidencyMode } from './runtime-residency'
import { llm } from './llm'
import { getSetting } from './database'
import {
  imageEngineSettings,
  imageModelTakesReferences,
  QWEN_IMAGE_21_COMPANIONS,
  sdImagePackFor,
  type SDImagePack
} from '@offgrid/models'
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
import {
  binRoots,
  dataDir,
  engineBuild,
  modelsDir,
  requireModelStorage,
  resourceDirs
} from './runtime-env'
import { modelEntryNames, resolveModelAsset } from './model-paths'
import { readDownloaded } from './downloaded-models'
import { sdServer, type SdServerContext } from './sd-server'
import { BLANK_IMAGE_MESSAGE, isBlankImage } from './imagegen/blank-image'
import {
  findSdBinaries,
  findSdBinary,
  imageBackendForRuntime,
  sdRanOnLabel,
  sdRuntimeLibraryEnv
} from './imagegen/sd-runtime'
import { standardModelDefaults, taesdFilename } from '../shared/image-defaults'
import { defaultImageModelFilename } from './image-default'
import {
  hasMlmodelc,
  isQwenImage21Model,
  isZImageModel,
  isQuantizedModel
} from './imagegen/runtime-detect'
import {
  isImageModelFile,
  hasCheckpointExt,
  stripCheckpointExt,
  ensureCheckpointExt
} from './imagegen/model-filter'
import { evaluateMemoryGuard, type MemoryGuardResult } from './imagegen/memory-guard'
import {
  ggufArchitecture,
  unetArchitecture,
  unetOnlyErrorMessage,
  usesSdxlCompanions
} from './imagegen/unet-architecture'
import {
  buildCoreMLArgs,
  buildQwenImage21Args,
  buildZImageArgs,
  buildFluxKleinArgs,
  buildStandardArgs,
  DEFAULT_NEGATIVE
} from './imagegen/args'
import { initialProgressState, reduceProgress, type ProgressEvent } from './imagegen/progress'
import { videoFitsGpu } from './video-memory'
import {
  resolveExistingOwnedEntry,
  resolveExistingOwnedPath,
  resolveOwnedDestination
} from './imagegen/owned-path'
import { IMAGE_CANCELLED_MESSAGE, ImageGenerationLifecycle } from './imagegen/generation-lifecycle'
import {
  imageMemoryGuardErrorMessage,
  type ImageGenerationPipelineUpdateContract,
  type ImageGenerationOutputContract,
  type ImageGenerationRequestContract
} from '../shared/image-generation-contract'

function findSdCli(): Promise<string | null> {
  return findSdBinary('sd-cli')
}

/** The Core ML (ANE) image-gen Swift helper, if bundled. */
function findCoreMLBin(): string | null {
  // Core ML is Apple-Silicon only — never offered off macOS (Windows/Linux use sd).
  if (process.platform !== 'darwin') return null
  for (const r of binRoots()) {
    const p = path.join(r, 'coreml-sd', 'coreml-sd')
    if (fs.existsSync(p)) return p
  }
  return null
}

/** A Core ML model is a DIRECTORY of compiled .mlmodelc resources, not a GGUF. */
function isCoreMLModelDir(p: string): boolean {
  if (process.platform !== 'darwin') return false // Core ML is macOS-only
  try {
    if (!fs.statSync(p).isDirectory()) return false
    return hasMlmodelc(fs.readdirSync(p))
  } catch {
    return false
  }
}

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

/** Resolve the TAESD decoder for a model's family, if the file is installed.
 *  Returns null (so callers just skip taesd) when it isn't — the feature is a
 *  no-op until the tiny decoder is downloaded into the models dir. */
export function resolveTaesd(base: string): string | null {
  return resolveModelAsset(taesdFilename(base))
}

/** Find a companion file (text encoder / vae) in the models dir by pattern. */
function findInModels(re: RegExp): string | null {
  try {
    const f = modelEntryNames().find((x) => re.test(x))
    return f ? resolveModelAsset(f) : null
  } catch {
    return null
  }
}

/** The FLUX klein pack (FLUX.2 klein, FLUX 3 Image Klein) a weight belongs to, if any. */
function fluxKleinPack(base: string): SDImagePack | undefined {
  const pack = sdImagePackFor(base)
  return pack?.family === 'flux2-klein' || pack?.family === 'flux3-klein' ? pack : undefined
}

// A GGUF checkpoint is loadable via `-m` only if it's a FULL pipeline (UNET + VAE
// + text encoder). Many SDXL quants on HF (e.g. animagine-xl, illustrious) ship
// the UNET ONLY — sd.cpp then can't detect the version ("get sd version from file
// failed") and aborts. Those need `--diffusion-model` + separate CLIP + VAE.
// Detect by scanning the tensor-name table (near the file start) for VAE + CLIP
// namespaces. On any read error we assume FULL so models that already work aren't
// regressed. Cached by path+size+mtime. (Z-Image/FLUX are handled separately.)
const ggufFullCache = new Map<string, boolean>()
function ggufIsFullCheckpoint(p: string): boolean {
  if (!/\.gguf$/i.test(p)) return true // .safetensors checkpoints are full pipelines
  let key: string
  try {
    const st = fs.statSync(p)
    key = `${p}:${st.size}:${st.mtimeMs}`
  } catch {
    return true
  }
  const cached = ggufFullCache.get(key)
  if (cached !== undefined) return cached
  let full = true
  try {
    const fd = fs.openSync(p, 'r')
    try {
      // The tensor-name table sits just after the (tiny) KV metadata, well within
      // the first few MB even for 2600-tensor checkpoints.
      const buf = Buffer.alloc(Math.min(4_000_000, fs.fstatSync(fd).size))
      fs.readSync(fd, buf, 0, buf.length, 0)
      const s = buf.toString('latin1')
      const hasVae = s.includes('first_stage_model') || s.includes('vae.') || s.includes('.vae')
      const hasClip =
        s.includes('cond_stage_model') ||
        s.includes('conditioner') ||
        s.includes('text_encoder') ||
        s.includes('text_model')
      full = hasVae && hasClip
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    full = true
  }
  ggufFullCache.set(key, full)
  return full
}

/** The `general.architecture` a GGUF declares in its header, or null if unreadable. */
function readGgufArchitecture(p: string): string | null {
  try {
    const fd = fs.openSync(p, 'r')
    try {
      // The architecture key is the first KV entry in practice; 1 MB covers any
      // metadata that precedes it in a UNET-only file (no tokenizer arrays).
      const buf = Buffer.alloc(Math.min(1_000_000, fs.fstatSync(fd).size))
      fs.readSync(fd, buf, 0, buf.length, 0)
      return ggufArchitecture(buf)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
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

/** A request with several reference images needs a model that reads them all; any other model
 *  would use only the first, so it is refused instead (status 400 for the gateway). */
function assertTakesReferences(base: string, references: string[] | undefined): void {
  if ((references?.length ?? 0) <= 1 || imageModelTakesReferences(base)) return
  throw Object.assign(
    new Error(
      `${stripCheckpointExt(base)} uses one reference image. Send one, or pick a model that takes several (Qwen-Image 2.1, FLUX.2 klein, FLUX 3 Image Klein).`
    ),
    { status: 400 }
  )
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
    sd.find((f) => !!fluxKleinPack(f))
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
  // Available if EITHER runtime is usable: sd-cli (with a model) or MLX/mflux.
  if (!nativeBinaryInstalled('image', 'sd-cli') && !mfluxAvailable())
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

let currentChild: ChildProcess | null = null
let remoteAbort: AbortController | null = null
const generationLifecycle = new ImageGenerationLifecycle()

/** Kill an in-progress generation. Returns true if one was running. */
export function cancelImageGen(): boolean {
  if (remoteAbort) {
    remoteAbort.abort()
    return true
  }
  cancelMflux() // no-op if mflux isn't the active runtime
  void sdServer.cancelCurrent() // cancels the in-flight job on the resident server (no-op if idle)
  if (!generationLifecycle.cancel()) return false
  // Cancellation owns the whole generation lifecycle, including the memory-reclaim
  // delay and native-server startup windows before a child/request exists. Recording
  // intent only when currentChild was set let Stop return true, then launch sd-cli
  // after the user had already cancelled.
  if (currentChild) {
    currentChild.kill('SIGKILL')
  }
  return true // mflux/persistent-server gen has no currentChild but still owns the lifecycle
}

/** The memory guard's view of one image model: its whole stack (diffusion model plus the text
 *  encoder, vision projector and VAE that load with it) against this machine's RAM. */
function imageMemoryGuard(model: string, coreml: boolean, totalGb: number): MemoryGuardResult {
  const safeSizeGb = (p: string | null | undefined): number => {
    try {
      return p && fs.existsSync(p) ? fs.statSync(p).size / 1e9 : 0
    } catch {
      return 0
    }
  }
  // Z-Image is a 3-model stack (diffusion transformer + Qwen3-4B text encoder +
  // FLUX VAE) all resident at once — the diffusion file alone wildly understates
  // its footprint. Count the encoder + VAE too, or the guard waves through a
  // combo that then overflows unified memory and freezes the box.
  const zImageStack = isZImageModel(path.basename(model))
  const qwenImageStack = isQwenImage21Model(path.basename(model))
  const flux = fluxKleinPack(path.basename(model))
  return evaluateMemoryGuard({
    companionGb: flux ? safeSizeGb(findInModels(flux.llm)) + safeSizeGb(findInModels(flux.vae)) : 0,
    totalGb,
    modelSizeGb: safeSizeGb(model),
    coreml,
    zImageStack,
    zEncoderGb: zImageStack ? safeSizeGb(findInModels(/qwen3-4b-instruct.*\.gguf$/i)) : 0,
    zVaeGb: zImageStack ? safeSizeGb(findInModels(/^ae\.(safetensors|sft)$|^ae.*\.gguf$/i)) : 0,
    qwenImageStack,
    qwenEncoderGb: qwenImageStack ? safeSizeGb(findInModels(QWEN_IMAGE_21_COMPANIONS.llm)) : 0,
    qwenVisionGb: qwenImageStack ? safeSizeGb(findInModels(QWEN_IMAGE_21_COMPANIONS.llmVision)) : 0,
    qwenVaeGb: qwenImageStack ? safeSizeGb(findInModels(QWEN_IMAGE_21_COMPANIONS.vae)) : 0
  })
}

/** What the image engine will hold once the given (or chosen) model is loaded, in MB: the
 *  guard's stack estimate. Undefined when no local image model is installed. */
export function expectedImageResidentMB(preferred?: string): number | undefined {
  const model = resolveModel(preferred)
  if (!model) return undefined
  const mb =
    imageMemoryGuard(model, isCoreMLModelDir(model), os.totalmem() / 1e9).modelGb *
    (1e9 / 1024 ** 2)
  // No file to measure (an mlx/ ID is a virtual path): no estimate, so the job takes the
  // unconditional eviction instead of being planned as if it needed no memory.
  return mb > 0 ? mb : undefined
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
          throw new GenerationFailure('busy', 'An image is already generating — please wait for it to finish.')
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
    throw new GenerationFailure('busy', 'An image is already generating — please wait for it to finish.')
  }
  if (!params.prompt.trim()) throw new Error('A prompt is required.')
  const cancelRuntime = (): void => {
    cancelMflux()
    void sdServer.cancelCurrent()
    currentChild?.kill('SIGKILL')
  }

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
    generationLifecycle.start(signal, cancelRuntime)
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
      currentChild = null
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
  assertTakesReferences(path.basename(model), params.referenceImages)
  // Core ML models are directories of .mlmodelc resources → routed to the ANE
  // Swift helper; everything else (GGUF) runs on sd-cli.
  const coreml = isCoreMLModelDir(model)
  if (params.initImage && (coreml || isZImageModel(path.basename(model)))) {
    throw new Error(
      `${coreml ? 'The selected Core ML image model' : 'The selected Z-Image model'} does not support image editing. Select a local image model that supports an init image.`
    )
  }
  const cli = coreml ? findCoreMLBin() : await findSdCli()
  if (!cli) {
    throw new Error(
      coreml
        ? 'Core ML helper (coreml-sd) not found in resources/bin/coreml-sd.'
        : 'Image generation binary (sd-cli) not found in resources/bin/sd.'
    )
  }

  // Memory guard (GGUF only) — on Apple Silicon unified memory, an oversized
  // model swaps to disk and FREEZES the machine. Refuse rather than freeze.
  // Core ML runs on the ANE with its own streaming, so it's exempt.
  // Reserve scales with RAM so an 8GB machine isn't blocked outright (a flat
  // 7GB reserve would leave it ~1GB and reject everything).
  const totalGb = os.totalmem() / 1e9
  const guard = imageMemoryGuard(model, coreml, totalGb)
  if (guard.overBudget && !params.allowUnsafeMemoryOverride) {
    throw new Error(
      imageMemoryGuardErrorMessage(
        `Not enough memory to run ${path.basename(model)} (~${guard.modelGb.toFixed(1)}GB resident) on this ${totalGb.toFixed(0)}GB machine. ` +
          `Pick a lighter image model (a Light build) in the image options.`
      )
    )
  }

  // LoRA adapters: inject <lora:NAME:WEIGHT> into the prompt (Core ML helper
  // doesn't support LoRA, so skip there). The --lora-model-dir flag is added to
  // the sd-cli args below.
  const loras = (params.loras || []).filter((l) => l.name && Number.isFinite(l.weight))
  if (!coreml && loras.length) {
    // HARD LIMIT: stable-diffusion.cpp can only merge a LoRA into FULL-PRECISION
    // (f16/f32) weights. Our shipped checkpoints are quantized (q8_0 / Q4_K) to
    // save disk, and the LoRA merge then aborts the binary (Metal: unsupported
    // op CPY/ADD; CPU: GGML_ASSERT src1->type == F32). Fail with a clear message
    // instead of crash-aborting. Re-enable once an f16 base model ships.
    if (isQuantizedModel(path.basename(model))) {
      throw new Error(
        `LoRAs can't be applied to "${path.basename(model)}" — it's a quantized model, and the image engine can only merge a LoRA into a full-precision (f16) model. LoRA support needs a non-quantized base model (not yet shipped).`
      )
    }
    const tags = loras.map((l) => `<lora:${l.name}:${l.weight}>`).join(' ')
    params.prompt = `${params.prompt} ${tags}`
  }

  const outDir = path.join(dataDir(), 'generated-images')
  fs.mkdirSync(outDir, { recursive: true })
  const seed = params.seed ?? -1
  const stamp = String(Date.now())
  const outPath = path.join(outDir, `img-${stamp}.png`)

  const base = path.basename(model)
  const isZImage = isZImageModel(base)
  const isQwenImage21 = isQwenImage21Model(base)
  const fluxPack = fluxKleinPack(base)
  const references = params.referenceImages?.length
    ? params.referenceImages
    : params.initImage
      ? [params.initImage]
      : []
  const previewPath = path.join(outDir, `preview-${stamp}.png`)

  // Reuse the existing server for resident checkpoints and Qwen's companion stack.
  // Progress observers must not force a fresh CLI process for every API request.
  const eligibleForServer =
    getResidencyMode('image') === 'resident' &&
    !coreml &&
    !isZImage &&
    !fluxPack &&
    !loras.length &&
    (isQwenImage21 || (!params.initImage && ggufIsFullCheckpoint(model)))
  if (eligibleForServer) {
    const defaults = standardModelDefaults(base)
    const engineSettings = imageEngineSettings(base)
    const context: SdServerContext = {
      modelPath: model,
      diffusionFa: true,
      convDirect: process.platform === 'darwin',
      taesdPath: !isQwenImage21 && params.fastVae ? (resolveTaesd(base) ?? undefined) : undefined
    }
    if (isQwenImage21) {
      context.diffusionModel = true
      context.llmPath = findInModels(/^Qwen3VL-8B-Instruct-(?!mmproj).*\.gguf$/i) ?? undefined
      context.llmVisionPath = findInModels(QWEN_IMAGE_21_COMPANIONS.llmVision) ?? undefined
      context.vaePath = findInModels(QWEN_IMAGE_21_COMPANIONS.vae) ?? undefined
      if (!context.llmPath || !context.vaePath || (params.initImage && !context.llmVisionPath)) {
        throw new Error(
          'Qwen-Image 2.1 companion files are missing. Download the complete model from Models.'
        )
      }
    }
    generationLifecycle.start(signal, cancelRuntime)
    try {
      await sdServer.ensureUp(context)
      const residentBinary = sdServer.getBinaryPath() ?? cli
      generationLifecycle.throwIfCancelled()
      const { png, seed: usedSeed } = await sdServer.generate(
        {
          prompt: params.prompt,
          negativePrompt: params.negativePrompt?.trim() || (isQwenImage21 ? '' : DEFAULT_NEGATIVE),
          width: params.width ?? defaults.defaultSize,
          height: params.height ?? defaults.defaultSize,
          steps: params.steps ?? defaults.defaultSteps,
          cfgScale: params.cfgScale ?? defaults.defaultCfg,
          // Same sampler and scheduler as the one-shot engine: Qwen keeps the engine's own schedule.
          sampleMethod: engineSettings.sampler,
          scheduler: engineSettings.scheduler,
          seed,
          refImages: references.length
            ? await Promise.all(
                references.map(async (ref) => (await fs.promises.readFile(ref)).toString('base64'))
              )
            : undefined
        },
        onProgress ? (progress) => onProgress({ ...progress, secPerStep: 0 }) : undefined
      )
      generationLifecycle.throwIfCancelled()
      // A blank frame is a failed run: the one-shot engine ladder below tries again, down to CPU.
      if (!(await isBlankImage(png))) {
        await fs.promises.writeFile(outPath, png)
        return {
          dataUrl: `data:image/png;base64,${png.toString('base64')}`,
          path: outPath,
          seed: usedSeed,
          model: base,
          computeBackend: await sdRanOnLabel(residentBinary)
        }
      }
      console.warn(
        '[imagegen] resident image engine returned a blank image; retrying through the engine ladder'
      )
      // The one-shot engine loads the model itself; two copies would not fit a small machine.
      await sdServer.stopForFallback()
      generationLifecycle.throwIfCancelled()
    } finally {
      generationLifecycle.finish()
      currentChild = null
    }
  }

  const threads = String(Math.max(1, usableCpuCount() - 2))
  // Live preview: write a rough partial image every step ('proj' needs no extra
  // model) so the UI can show the image forming step-by-step.
  const previewArgs = [
    '--preview',
    'proj',
    '--preview-path',
    previewPath,
    '--preview-interval',
    '1'
  ]

  let args: string[]
  // The weight files of a model whose arguments offload to the CPU; the GPU keeps them when it clearly can.
  let offloadWeights: string[] = []
  if (coreml) {
    // Core ML (ANE) helper — directory model, prompt to PNG. No preview file.
    args = buildCoreMLArgs({
      model,
      prompt: params.prompt,
      outPath,
      steps: params.steps,
      seed,
      negativePrompt: params.negativePrompt
    })
  } else if (isZImage) {
    // Z-Image is a separate stack: diffusion transformer + Qwen3-4B text encoder
    // (--llm) + FLUX VAE (--vae). Resolve the companion files here (I/O); the
    // pure builder assembles the flags with the turbo defaults.
    const llm = findInModels(/qwen3-4b-instruct.*\.gguf$/i)
    const vae = findInModels(/^ae\.(safetensors|sft)$|^ae.*\.gguf$/i)
    if (!llm)
      throw new Error(
        'Z-Image text encoder (Qwen3-4B-Instruct) not found — download it from Models.'
      )
    if (!vae) throw new Error('Z-Image VAE (ae.safetensors) not found — download it from Models.')
    offloadWeights = [model, llm, vae]
    args = buildZImageArgs({
      model,
      llm,
      vae,
      prompt: params.prompt,
      outPath,
      width: params.width,
      height: params.height,
      steps: params.steps,
      cfgScale: params.cfgScale,
      seed,
      threads,
      previewArgs
    })
  } else if (fluxPack) {
    // FLUX.2 klein / FLUX 3 Image Klein: diffusion transformer + Qwen text encoder + FLUX.2 VAE.
    const llm = findInModels(fluxPack.llm)
    const vae = findInModels(fluxPack.vae)
    if (!llm || !vae)
      throw new Error(
        `The ${fluxPack.family === 'flux3-klein' ? 'FLUX 3 Image Klein' : 'FLUX.2 klein'} ${llm ? 'VAE' : 'text encoder'} is missing. Download the complete model from Models.`
      )
    offloadWeights = [model, llm, vae]
    args = buildFluxKleinArgs({
      model,
      llm,
      vae,
      prompt: params.prompt,
      outPath,
      width: params.width,
      height: params.height,
      steps: params.steps,
      cfgScale: params.cfgScale,
      seed,
      threads,
      previewArgs,
      initImage: params.initImage,
      refImages: references
    })
  } else if (isQwenImage21) {
    const llm = findInModels(QWEN_IMAGE_21_COMPANIONS.llm)
    const llmVision = findInModels(QWEN_IMAGE_21_COMPANIONS.llmVision)
    const vae = findInModels(QWEN_IMAGE_21_COMPANIONS.vae)
    if (!llm)
      throw new Error(
        'Qwen-Image 2.1 text encoder (Qwen3-VL-8B-Instruct) not found — download the complete model from Models.'
      )
    if (!llmVision && params.initImage)
      throw new Error(
        'Qwen-Image 2.1 vision projector not found — download the complete model from Models.'
      )
    if (!vae)
      throw new Error('Qwen-Image 2.1 VAE not found — download the complete model from Models.')
    offloadWeights = [model, llm, vae, ...(llmVision ? [llmVision] : [])]
    args = buildQwenImage21Args({
      model,
      llm,
      llmVision: llmVision ?? '',
      vae,
      prompt: params.prompt,
      outPath,
      width: params.width,
      height: params.height,
      steps: params.steps,
      cfgScale: params.cfgScale,
      seed,
      threads,
      previewArgs,
      initImage: params.initImage,
      refImages: references
    })
  } else {
    // Full checkpoint → load with -m. UNET-only SDXL quant → load the diffusion
    // model separately and supply SDXL CLIP-L/CLIP-G + VAE. Another architecture
    // (e.g. Qwen-Image) or missing companions → fail with a message that matches
    // the model's architecture instead of the cryptic sd.cpp abort.
    let modelFlags: string[]
    if (ggufIsFullCheckpoint(model)) {
      modelFlags = ['-m', model]
    } else {
      const arch = unetArchitecture(readGgufArchitecture(model), base)
      const sdxl = usesSdxlCompanions(arch)
      const clipL = findInModels(/clip[_-]?l.*\.(safetensors|gguf)$/i)
      const clipG = findInModels(/clip[_-]?g.*\.(safetensors|gguf)$/i)
      const sdxlVae = findInModels(/(sdxl[_-]?vae|vae[_-]?sdxl|sdxl.*vae).*\.(safetensors|gguf)$/i)
      if (sdxl && clipL && clipG && sdxlVae) {
        modelFlags = [
          '--diffusion-model',
          model,
          '--clip_l',
          clipL,
          '--clip_g',
          clipG,
          '--vae',
          sdxlVae
        ]
      } else {
        const dir = modelsDir()
        const usable = listImageModels()
          .filter(
            (f) => /z[-_]?image|lightning/i.test(f) || ggufIsFullCheckpoint(path.join(dir, f))
          )
          .map((f) => path.basename(f))
        throw new Error(unetOnlyErrorMessage(base, arch, usable))
      }
    }
    // Per-model defaults (steps/cfg/schedule/size) come from the shared
    // standardModelDefaults inside the pure builder — single source of truth.
    // TAESD decode is OFF by default; resolve it here (I/O) only when fastVae is
    // set, and the builder decides taesd-vs-vae-tiling.
    const cliTaesd = params.fastVae ? resolveTaesd(base) : null
    args = buildStandardArgs({
      base,
      modelFlags,
      prompt: params.prompt,
      outPath,
      width: params.width,
      height: params.height,
      steps: params.steps,
      cfgScale: params.cfgScale,
      seed,
      threads,
      previewArgs,
      taesdPath: cliTaesd,
      negativePrompt: params.negativePrompt,
      initImage: params.initImage,
      strength: params.strength
    })
  }

  if (!coreml && process.platform === 'darwin')
    args.push('--diffusion-conv-direct', '--vae-conv-direct')

  // Point sd-cli at the LoRA folder so the <lora:NAME:weight> tags resolve.
  if (!coreml && loras.length) {
    args.push('--lora-model-dir', loraDir())
  }

  generationLifecycle.start(signal, cancelRuntime)
  // CRITICAL on Apple Silicon (unified memory): the LLM (gemma) and the image
  // model can't both be resident — together they overflow RAM and the whole
  // system swaps/hangs. The ModalityQueue has already evicted the LLM (evicts:
  // ['llm']) AND blocks the capture pipeline from respawning it while this heavy
  // tier-2 job holds the slot.
  // Give the OS time to actually reclaim the freed LLM pages before the image
  // model's load spike — otherwise the brief overlap causes a short stutter.
  try {
    await generationLifecycle.waitForMemoryReclaim()
    const runNativeCli = (
      runtime: string,
      cpuOnly = false,
      backend = 'cpu',
      lean = false
    ): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        // cwd at the binary dir so @executable_path rpath resolves libstable-diffusion.dylib.
        const binDir = path.dirname(runtime)
        // A lean run keeps every weight on the GPU; the others offload idle weights to the CPU.
        const runtimeArgs = lean ? args.filter((arg) => arg !== '--offload-to-cpu') : [...args]
        if (cpuOnly && backend !== 'cpu') runtimeArgs.push('--backend', 'cpu')
        const child = spawn(runtime, runtimeArgs, {
          cwd: binDir,
          env: { ...process.env, ...sdRuntimeLibraryEnv(process.platform, runtime, process.env) }
        })
        const debugNativeLogs = process.env.OFFGRID_NATIVE_LOGS === '1'
        if (debugNativeLogs) {
          console.info(
            `[imagegen:native] backend=${imageBackendForRuntime(process.platform, runtime)} runtime=${runtime}`
          )
        }
        const backendState = beginRuntimeBackend('image', model)
        currentChild = child
        let log = ''
        // Pure progress reducer owns the seed parse + the denoise->decode phase
        // transition; the shell only handles the preview PNG read + the callback.
        let progress = initialProgressState(seed)
        let progressBuffer = ''
        let latestProgressEvent: ProgressEvent | undefined
        let previewVersion = ''
        const readPreview = (): string | undefined => {
          try {
            if (!fs.existsSync(previewPath)) return undefined
            const stat = fs.statSync(previewPath)
            const version = `${stat.mtimeMs}:${stat.size}`
            if (version === previewVersion) return undefined
            previewVersion = version
            return `data:image/png;base64,${fs.readFileSync(previewPath).toString('base64')}`
          } catch {
            return undefined
          }
        }
        // sd-cli prints a step before its preview PNG has finished writing. Poll
        // the file independently so the final step cannot leave the previous
        // preview on screen while the final VAE decode is still running.
        const previewPoll = setInterval(() => {
          if (!onProgress || !latestProgressEvent) return
          const preview = readPreview()
          if (preview) onProgress({ ...latestProgressEvent, preview })
        }, 250)
        const capture = (stream: 'stdout' | 'stderr', d: Buffer): void => {
          const s = d.toString()
          log += s
          backendState.observe(s, true)
          if (debugNativeLogs) {
            const destination = stream === 'stdout' ? process.stdout : process.stderr
            destination.write(`[sd-cli:${stream}] ${s}`)
          }
          // Terminal progress lines can arrive across multiple data chunks. Keep a
          // short rolling buffer so "12/" and "42" still become step 12 of 42.
          progressBuffer = `${progressBuffer}${s}`.slice(-2048)
          const { state, event } = reduceProgress(progress, progressBuffer, params.steps)
          progress = state
          if (onProgress && event) {
            latestProgressEvent = event
            const preview = readPreview()
            onProgress({ ...event, preview })
          }
        }
        child.stdout.on('data', (data: Buffer) => capture('stdout', data))
        child.stderr.on('data', (data: Buffer) => capture('stderr', data))
        child.on('error', (error) => {
          backendState.fail(error)
          clearInterval(previewPoll)
          reject(error)
        })
        child.on('close', (code) => {
          backendState.stop()
          const preview = readPreview()
          if (onProgress && latestProgressEvent && preview) {
            onProgress({ ...latestProgressEvent, preview })
          }
          clearInterval(previewPoll)
          if (generationLifecycle.isCancelled()) {
            reject(new Error(IMAGE_CANCELLED_MESSAGE))
          } else if (code === 0) {
            // stash the resolved seed for the caller via closure
            ;(params as ImageGenParams & { _seed?: number })._seed = progress.resolvedSeed
            resolve()
          } else {
            reject(new Error(`Image generation failed (exit ${String(code)}): ${log.slice(-400)}`))
          }
        })
      })

    const ladder = coreml
      ? [{ path: cli, backend: 'metal', cpuOnly: false }]
      : await findSdBinaries('sd-cli')
    // The video rule (video-memory.ts): an NVIDIA GPU with clearly enough free memory first runs
    // without CPU offload, then the same GPU with it, then the next engine.
    const neededMB =
      offloadWeights.reduce(
        (sum, file) => sum + (fs.existsSync(file) ? fs.statSync(file).size : 0),
        0
      ) /
      (1024 * 1024)
    const runtimes = ladder.flatMap((step) =>
      offloadWeights.length && videoFitsGpu(step.backend, step.cpuOnly, neededMB)
        ? [
            { ...step, lean: true },
            { ...step, lean: false }
          ]
        : [{ ...step, lean: false }]
    )
    let completedRuntime: string | undefined
    let completedCpuOnly = false
    let lastError: unknown
    for (const [index, step] of runtimes.entries()) {
      const runtime = step.path
      try {
        await recordAIRequest(
          {
            modality: 'image',
            source: 'Image runtime attempt',
            model: path.basename(model),
            backend: step.cpuOnly ? 'CPU' : imageBackendForRuntime(process.platform, runtime),
            request: params
          },
          async () => runNativeCli(runtime, step.cpuOnly, step.backend, step.lean)
        )
        // A blank frame is a failed run, so the next engine (down to CPU) gets the prompt.
        // The blank file is removed first: outPath is in the gallery folder, and a run that failed
        // must not leave its flat frame there for the Gallery to show.
        if (!coreml && (await isBlankImage(outPath))) {
          await fs.promises.rm(outPath, { force: true })
          throw new Error(BLANK_IMAGE_MESSAGE)
        }
        completedRuntime = runtime
        completedCpuOnly = step.cpuOnly
        break
      } catch (error) {
        lastError = error
        const next = runtimes[index + 1]
        if (!next || generationLifecycle.isCancelled()) throw error
        currentAIRequest()?.update({
          metrics: { takeover: `An earlier engine failed: ${errorText(error)}` }
        })
        console.warn(
          `[imagegen] ${imageBackendForRuntime(process.platform, runtime)} runtime failed; retrying with ${imageBackendForRuntime(process.platform, next.path)}`,
          error
        )
      }
    }
    if (completedRuntime)
      currentAIRequest()?.update({ metrics: { build: engineBuild(completedRuntime) } })
    if (!completedRuntime)
      throw lastError ?? new Error('No image engine is installed for this choice.')

    if (!fs.existsSync(outPath)) throw new Error('Image generation produced no output file.')
    const b64 = fs.readFileSync(outPath).toString('base64')
    const finalSeed = (params as ImageGenParams & { _seed?: number })._seed ?? seed
    return {
      dataUrl: `data:image/png;base64,${b64}`,
      path: outPath,
      seed: finalSeed,
      model: path.basename(model),
      computeBackend: coreml
        ? 'Core ML runtime (device unknown)'
        : completedCpuOnly
          ? 'SD runtime (CPU only)'
          : await sdRanOnLabel(completedRuntime)
    }
  } finally {
    generationLifecycle.finish()
    currentChild = null
    fs.promises.unlink(previewPath).catch(() => {})
    // LLM warm-back-up happens once in the generateImage() wrapper's finally
    // (covers both this sd-cli path and the mflux path).
  }
}

/** Image generation as a ManagedRuntime for the shared residency seam. Only the
 *  RESIDENT sd-server holds memory between images; evict stops it so another
 *  modality can reclaim the RAM. The server lazily re-spawns on the next eligible
 *  resident generation (ensureUp), and the one-shot sd-cli/mflux paths hold nothing
 *  between jobs. */
export const imageRuntime: ManagedRuntime = {
  modality: 'image',
  footprintMB: () => sdServer.residentMB(),
  expectedMB: () => expectedImageResidentMB() ?? 0,
  evict: () => {
    sdServer.stop()
  },
  release: () => {
    sdServer.stop()
  }
}
