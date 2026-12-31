// Pictures, through OGAI-E's one call. OGAI-E picks the chip and the settings left out, checks the memory, loads the
// model, draws, and moves to the next chip when one fails. This says which files, what the person set, and what to
// tell them.
import fs from 'node:fs'
import { OgaiError, type MediaProgress } from '@ogai/sdk'
import {
  imageMemoryGuardErrorMessage,
  type ImageGenerationProgressContract,
  type ImageGenerationRequestContract
} from '../../shared/image-generation-contract'
import { currentAIRequest } from '../ai-request-log'
import { GenerationFailure } from '../generation-failure'
import { filesMB } from '../model-footprint'
import { ogai, ogaiRunning, useCurrentEngines } from '../ogai'
import { cardLabel, chosenChip, listMediaModel } from '../ogai-media'
import { beginRuntimeBackend } from '../runtime-backends'
import { getResidencyMode } from '../runtime-residency'
import { getVideoMemoryMode } from '../video-memory'
import { readsAvoidText, type PictureModelFiles } from './model-files'

export const BLANK_IMAGE_MESSAGE =
  'The image engine returned a blank picture (one flat colour). Try again, or pick another image model.'

/** Memory a model takes while it draws, for each byte of its files. */
const WORKING_SHARE = 1.4

/** The model in memory. */
let held: { name: string; files: string[] } | null = null
/** What Settings shows of it. */
let shown: ReturnType<typeof beginRuntimeBackend> | null = null
/** A model on its way out. The next picture waits, or its own model would go with it. */
let freeing: Promise<void> = Promise.resolve()
export const pictureMB = (files: readonly string[]): number => filesMB(files) * WORKING_SHARE
export const heldPictureMB = (): number => (held ? pictureMB(held.files) : 0)

/** Frees the model. Nothing is started for it: with OGAI-E down there is nothing to free. */
export function freePicture(): Promise<void> {
  const was = held
  held = null
  shown?.stop()
  shown = null
  if (!was || !ogaiRunning()) return freeing
  const gone = ogai().then((ai) => ai.unload(was.name))
  freeing = Promise.allSettled([freeing, gone]).then(() => undefined)
  return freeing
}

/** OGAI-E's progress as the app shows it: which step, how long one takes, and how the picture looks so far. */
function stepsOf(
  model: string,
  onProgress?: (progress: ImageGenerationProgressContract) => void
): (progress: MediaProgress) => void {
  let first: { step: number; at: number } | undefined
  let last: ImageGenerationProgressContract | undefined
  let label: string | undefined
  const say = (next: ImageGenerationProgressContract): void => {
    last = next
    onProgress?.(next)
  }
  return (progress) => {
    if (progress.phase === 'loading') {
      shown = beginRuntimeBackend('image', model)
      label = progress.device && cardLabel(progress.device, progress.backend_reported)
      return
    }
    if (progress.phase === 'moving') {
      first = undefined
      currentAIRequest()?.update({
        metrics: { takeover: `An earlier engine failed: ${progress.reason}` }
      })
      return
    }
    if (label) shown?.ready(label)
    label = undefined
    const { step, total, preview } = progress
    if (progress.phase === 'drawing' && step !== undefined && total !== undefined) {
      first ??= { step, at: Date.now() }
      const done = step - first.step
      const secPerStep = done > 0 ? (Date.now() - first.at) / 1000 / done : 0
      say({ step, total, secPerStep, phase: 'sampling', ...(preview ? { preview } : {}) })
    } else if (progress.phase === 'decoding' && last) {
      say({ ...last, step: last.total, phase: 'decoding', preview })
    }
  }
}

const asBase64 = async (file: string): Promise<string> =>
  (await fs.promises.readFile(file)).toString('base64')

export interface Picture {
  png: Buffer
  seed: number
  /** The card that made it. */
  chip: string
  steps?: number
  guidance?: number
}

/** Makes one picture. `loras` are files on this computer. */
export async function drawPicture(
  files: PictureModelFiles,
  request: Omit<ImageGenerationRequestContract, 'loras'>,
  loras: { path: string; weight: number }[],
  signal: AbortSignal,
  onProgress?: (progress: ImageGenerationProgressContract) => void
): Promise<Picture> {
  await freeing
  await useCurrentEngines()
  const ai = await ogai()
  const model = await listMediaModel(ai, 'image', files)
  const { tiny_decoder: _small, ...weights } = files
  held = { name: model, files: Object.values(weights) }
  const pictures = request.referenceImages?.length
    ? request.referenceImages
    : request.initImage
      ? [request.initImage]
      : []
  try {
    const reply = await ai.run(
      {
        type: 'image',
        model,
        ...chosenChip('image'),
        input: {
          prompt: request.prompt,
          negative_prompt: readsAvoidText(
            files.main,
            getResidencyMode('image') === 'resident' && !loras.length
          )
            ? request.negativePrompt
            : undefined,
          width: request.width,
          height: request.height,
          steps: request.steps,
          guidance: request.cfgScale,
          seed: request.seed,
          ...(pictures.length
            ? { input_references: await Promise.all(pictures.map(asBase64)) }
            : {}),
          strength: request.strength,
          loras,
          // Only when it is installed: without it the picture is decoded the full way.
          fast_decoder: request.fastVae === true && files.tiny_decoder !== undefined,
          save_memory: getVideoMemoryMode() === 'save',
          allow_low_memory: request.allowUnsafeMemoryOverride === true
        }
      },
      // A big picture on a slow processor takes as long as it takes. The person's Stop ends it.
      { signal, timeoutMs: 0, onProgress: stepsOf(files.main, onProgress) }
    )
    const [first] = reply.data
    const { device, backend_reported: reported, build } = reply.ran_on
    if (build) currentAIRequest()?.update({ metrics: { build } })
    return {
      png: Buffer.from(reply.image),
      seed: first?.seed ?? request.seed ?? -1,
      chip: cardLabel(device, reported),
      steps: reply.steps,
      guidance: reply.guidance
    }
  } catch (error) {
    if (!signal.aborted) shown?.fail(error)
    throw pictureError(error)
  } finally {
    if (getResidencyMode('image') === 'on-demand') await freePicture()
  }
}

/** OGAI-E's refusal in the terms the app acts on: too big for this computer, which the person may override. */
function pictureError(error: unknown): unknown {
  if (!(error instanceof OgaiError)) return error
  const code = error.body?.error?.code
  if (code === 'not_enough_memory') return new Error(imageMemoryGuardErrorMessage(error.message))
  if (code === 'blank_picture') return new GenerationFailure('engine_crashed', BLANK_IMAGE_MESSAGE)
  if (code === 'out_of_memory')
    return new GenerationFailure('out_of_memory', error.message, { cause: error })
  if (error.status >= 500)
    return new GenerationFailure('engine_crashed', error.message, { cause: error })
  return error
}
