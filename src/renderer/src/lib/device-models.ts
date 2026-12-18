// What this computer has for each kind of model, in the shared readiness terms (@offgrid/features
// DeviceModels): read from the same calls the Active models panel makes, so Settings › Features and that
// panel never disagree about what is ready.
import type { DeviceModels } from '@offgrid/features'
import { modelCapabilities, type CapabilitySource } from '@offgrid/models'

interface CatalogEntry extends CapabilitySource {
  id: string
  remoteServerId?: string
}

/** Catalog kinds per shared need. Voice is text-to-speech; speech is transcription. */
const KINDS = {
  chat: ['text', 'vision'],
  image: ['image'],
  video: ['video'],
  voice: ['voice', 'speech'],
  speech: ['transcription']
} as const

export async function readDeviceModels(): Promise<DeviceModels> {
  const api = window.api
  const [catalog, installedIds, textId, modal, activeIds, imageStatus, videoStatus] =
    await Promise.all([
      api.getModelCatalog(),
      api.getInstalledModels(),
      api.getActiveModel(),
      api.getActiveModalities(),
      api.getActiveModelIds(),
      api.imageGenStatus().catch(() => null),
      api.videoGenStatus().catch(() => null)
    ])
  const models: CatalogEntry[] = catalog?.models ?? []
  const installed = new Set<string>(installedIds ?? [])
  const active = new Set<string>(activeIds ?? [])
  const here = (kinds: readonly string[]): CatalogEntry[] =>
    models.filter((m) => kinds.includes(m.kind) && (installed.has(m.id) || m.remoteServerId))
  const sees = (m: CatalogEntry): boolean => modelCapabilities(m).includes('vision')

  // A remote server's chosen model wins over the local one, as everywhere else.
  const chat =
    models.find(
      (m) => m.remoteServerId && KINDS.chat.includes(m.kind as 'text') && active.has(m.id)
    ) ?? here(KINDS.chat).find((m) => m.id === (textId ?? modal?.text))
  // Image, video and voice engines use the first one installed when none is chosen.
  const ready = (chosen: unknown, kinds: readonly string[]): boolean =>
    Boolean(chosen) || here(kinds).length > 0
  return {
    chat: { ready: Boolean(chat), canChoose: here(KINDS.chat).length > 0 },
    vision: { ready: chat ? sees(chat) : false, canChoose: here(KINDS.chat).some(sees) },
    image: { ready: ready(modal?.image ?? imageStatus?.active, KINDS.image) },
    video: { ready: ready(modal?.video ?? videoStatus?.active, KINDS.video) },
    voice: { ready: ready(modal?.speech, KINDS.voice) },
    speech: { ready: ready(modal?.transcription, KINDS.speech) }
  }
}
