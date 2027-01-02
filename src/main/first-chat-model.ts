import { emptySlotFor } from './model-activation-request'
import { activateModel, onModelDownloaded } from './models-manager'
import { estimateModelFit } from './setup'

/** The first chat model is the one in use when it lands, whatever page is open: a question may be waiting for it.
 *  One that does not run well on this computer waits to be chosen, as on the Models page. */
export function useFirstChatModelWhenItLands(): void {
  onModelDownloaded((modelId) => {
    void (async () => {
      if ((await emptySlotFor(modelId)) !== 'chat') return
      if ((await estimateModelFit(modelId)).level !== 'ok') return
      const result = await activateModel(modelId)
      if (!result.success) throw new Error(result.error)
    })().catch((error: unknown) =>
      console.warn('[models] the first chat model was not made active', error)
    )
  })
}
