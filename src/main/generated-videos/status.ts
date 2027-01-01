import fs from 'node:fs'
import {
  isSupportedVideoWeight,
  isVideoWeightAvailableOn,
  videoModelDefaults,
  videoPackFiles,
  type VideoModelPack
} from '@offgrid/models'
import { nvidiaMemoryNow } from 'ogai-e'
import { callHook, HOOKS } from '../bootstrap/hookRegistry'
import { resolveExistingOwnedEntry } from '../imagegen/owned-path'
import { modelsDir } from '../runtime-env'

export interface VideoGenerationStatus {
  available: boolean
  models: string[]
  active: string | null
  reason?: string
  /** Each model's own settings on this computer, before the person's. */
  defaults?: Record<string, ReturnType<typeof videoModelDefaults>>
}

let gpuMemoryGb: number | undefined
/** A video model's settings on this computer: a card with more memory makes longer clips. */
export function videoDefaultsHere(weight: string): ReturnType<typeof videoModelDefaults> {
  gpuMemoryGb ??= (nvidiaMemoryNow()?.totalMB ?? 0) / 1024
  return videoModelDefaults(weight, gpuMemoryGb)
}

/** Complete video model packs on this computer. Model files stay core: Models manages them. */
export function installedVideoPacks(): Array<{ name: string; pack: VideoModelPack }> {
  const directory = modelsDir()
  try {
    const present = fs.readdirSync(directory)
    return present
      .filter(
        (name) => isSupportedVideoWeight(name) && isVideoWeightAvailableOn(name, process.platform)
      )
      .flatMap((name) => {
        const names = videoPackFiles(name, present)!
        const pack: Record<string, string> = {}
        for (const [role, file] of Object.entries(names)) {
          const owned = resolveExistingOwnedEntry(directory, file)
          if (!owned) return []
          pack[role] = owned
        }
        return [{ name, pack: pack as unknown as VideoModelPack }]
      })
  } catch {
    return []
  }
}

/** Video generation is a Pro feature. Without Pro, installed packs are listed but unavailable. */
export function videoGenerationStatus(
  options: { localOnly?: boolean } = {}
): VideoGenerationStatus {
  return (
    callHook<VideoGenerationStatus>(HOOKS.videoStatus, options) ?? {
      available: false,
      models: installedVideoPacks().map((item) => item.name),
      active: null,
      reason: 'Video needs Off Grid AI Pro.'
    }
  )
}
