// A chat model that was just downloaded is made ready for its first load. OGAI-E knows what this computer needs for
// that: today, compiling the model for an Intel NPU, which takes minutes.
import { llm } from '../llm'
import { onModelDownloaded } from '../models-manager'
import { ogai } from '../ogai'
import { installedChatFiles } from './chat-files'
import { listOnOgai } from './ogai-server'

export function prepareDownloadedModels(): void {
  onModelDownloaded((modelId) => {
    void (async () => {
      const files = await installedChatFiles(modelId)
      if (!files) return
      const ai = await ogai()
      await ai.prepare(await listOnOgai(ai, files), llm.settingsForNewModel())
    })().catch((error: unknown) => console.warn('[models] not made ready ahead of time:', error))
  })
}
