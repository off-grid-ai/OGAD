// The files that make up a picture model: one complete checkpoint, or a diffusion model with the text encoder and VAE
// it needs beside it. What is missing is said in words the person can act on.
import fs from 'node:fs'
import path from 'node:path'
import {
  isQwenImage21Model,
  isZImageModel,
  SD_IMAGE_PACKS,
  sdImagePackFor,
  type SDImagePack
} from '@offgrid/models'
import { taesdFilename } from '../../shared/image-defaults'
import { modelEntryNames, resolveModelAsset } from '../model-paths'
import {
  ggufArchitecture,
  unetArchitecture,
  unetOnlyErrorMessage,
  usesSdxlCompanions
} from './unet-architecture'

/** A model's files by the names OGAI-E gives them. */
export type PictureModelFiles = { main: string } & Record<string, string>

/** The small decoder for a model's family, when it is installed. */
export function resolveTaesd(base: string): string | null {
  return resolveModelAsset(taesdFilename(base))
}

/** A companion file in the models folders, by pattern. */
function findInModels(re: RegExp): string | null {
  try {
    const name = modelEntryNames().find((entry) => re.test(entry))
    return name ? resolveModelAsset(name) : null
  } catch {
    return null
  }
}

function head(file: string, bytes: number): Buffer {
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(Math.min(bytes, fs.fstatSync(fd).size))
    fs.readSync(fd, buffer, 0, buffer.length, 0)
    return buffer
  } finally {
    fs.closeSync(fd)
  }
}

const completeness = new Map<string, boolean>()

/** Whether a checkpoint holds its own VAE and text encoder. Many SDXL quants on Hugging Face ship the UNET alone. The
 *  tensor names sit in the first few MB. A file that can't be read counts as complete, so the engine has its say. */
function isComplete(file: string): boolean {
  if (!/\.gguf$/i.test(file)) return true
  try {
    const { size, mtimeMs } = fs.statSync(file)
    const key = `${file}:${size}:${mtimeMs}`
    const known = completeness.get(key)
    if (known !== undefined) return known
    const names = head(file, 4_000_000).toString('latin1')
    const complete =
      /first_stage_model|vae\.|\.vae/.test(names) &&
      /cond_stage_model|conditioner|text_encoder|text_model/.test(names)
    completeness.set(key, complete)
    return complete
  } catch {
    return true
  }
}

function architectureOf(file: string): string | null {
  try {
    return ggufArchitecture(head(file, 1_000_000))
  } catch {
    return null
  }
}

const PACK_NAMES = {
  'qwen-image-2.1': 'Qwen-Image 2.1',
  'z-image': 'Z-Image',
  'flux2-klein': 'FLUX.2 klein',
  'flux3-klein': 'FLUX 3 Image Klein'
} as const

/** The pack a model belongs to. People rename these files, so Qwen-Image 2.1 and Z-Image are known by any spelling. */
function packOf(base: string): SDImagePack | undefined {
  const family = isQwenImage21Model(base)
    ? 'qwen-image-2.1'
    : isZImageModel(base)
      ? 'z-image'
      : undefined
  return family ? SD_IMAGE_PACKS.find((pack) => pack.family === family) : sdImagePackFor(base)
}

/** Whether the engine reads the avoid text. A pack's one-shot run never did; Qwen-Image does while it stays loaded. */
export function readsAvoidText(model: string, staysLoaded: boolean): boolean {
  const pack = packOf(path.basename(model))
  return !pack || (pack.family === 'qwen-image-2.1' && staysLoaded)
}

/** Every file `model` loads with. `installed` are the image models on this computer, to suggest instead when this one
 *  can't be completed. Throws when a part is missing. */
export function pictureModelFiles(
  model: string,
  editing: boolean,
  installed: () => string[]
): PictureModelFiles {
  const base = path.basename(model)
  const pack = packOf(base)
  if (pack) {
    const name = PACK_NAMES[pack.family]
    const need = (part: string, re: RegExp): string => {
      const file = findInModels(re)
      if (file) return file
      throw new Error(`The ${name} ${part} is missing. Download the complete model from Models.`)
    }
    const vision = pack.llmVision && findInModels(pack.llmVision)
    const files = { main: model, text_encoder: need('text encoder', pack.llm) }
    if (pack.llmVision && editing && !vision) need('vision projector', pack.llmVision)
    return { ...files, vae: need('VAE', pack.vae), ...(vision ? { vision } : {}) }
  }
  const decoder = resolveTaesd(base)
  const small: Record<string, string> = decoder ? { tiny_decoder: decoder } : {}
  if (isComplete(model)) return { main: model, ...small }
  const architecture = unetArchitecture(architectureOf(model), base)
  const clipL = findInModels(/clip[_-]?l.*\.(safetensors|gguf)$/i)
  const clipG = findInModels(/clip[_-]?g.*\.(safetensors|gguf)$/i)
  const vae = findInModels(/(sdxl[_-]?vae|vae[_-]?sdxl|sdxl.*vae).*\.(safetensors|gguf)$/i)
  if (usesSdxlCompanions(architecture) && clipL && clipG && vae)
    return { main: model, clip_l: clipL, clip_g: clipG, vae, ...small }
  const usable = installed().filter((name) => {
    const file = resolveModelAsset(name)
    return /z[-_]?image|lightning/i.test(name) || (file !== null && isComplete(file))
  })
  throw new Error(
    unetOnlyErrorMessage(
      base,
      architecture,
      usable.map((name) => path.basename(name))
    )
  )
}

/** The files a loaded model holds, for a guess at its memory. Never throws: a model with a part missing holds what it
 *  has. */
export function presentModelFiles(model: string): string[] {
  try {
    const { tiny_decoder: _small, ...files } = pictureModelFiles(model, false, () => [])
    return Object.values(files)
  } catch {
    return [model]
  }
}
