import { activateModel, getStorageInfo, onModelDownloaded } from './models-manager'
import { llm } from './llm'
import { parseRemoteVisionModelId } from '../shared/remote-vision-server'
import { remoteServerIdFor } from './vision/remote-vision-server'
import { writeDiagnosticLog } from './diagnostics-log'

/** Activation and runtime startup shared by the HTTP gateway and sealed bridge. */
export async function activateModelFromRequest(
  modelId: string,
  kind?: string
): Promise<{ success: boolean; error?: string }> {
  const result = await activateModel(modelId, kind)
  if (result.success && !parseRemoteVisionModelId(modelId)) {
    void llm.init().catch((error) => {
      writeDiagnosticLog(
        'gateway',
        'model_activation.start_failed',
        { model: modelId, error: error instanceof Error ? error.message : String(error) },
        'error'
      )
    })
  }
  return result
}

/** Chat models of either kind share one active slot. */
const slotOf = (kind: string | undefined): string | undefined =>
  kind === 'text' || kind === 'vision' ? 'chat' : kind

/** The slot an installed model would be the first to fill, if nothing fills it. */
async function emptySlotFor(modelId: string): Promise<string | undefined> {
  const { models } = await getStorageInfo()
  const slot = slotOf(models.find((model) => model.id === modelId)?.kind)
  // Chat on a model server fills the slot too: only the person moves it back to this computer.
  if (slot === 'chat' && remoteServerIdFor('text')) return undefined
  return models.some((model) => model.active && slotOf(model.kind) === slot) ? undefined : slot
}

/** The first chat model is the one in use when it lands, whatever page is open: a question may be waiting for it.
 *  One that does not run well on this computer waits to be chosen, as on the Models page. */
export function useFirstChatModelWhenItLands(): void {
  onModelDownloaded((modelId) => {
    void (async () => {
      if ((await emptySlotFor(modelId)) !== 'chat') return
      const { estimateModelFit } = await import('./setup')
      if ((await estimateModelFit(modelId)).level !== 'ok') return
      const result = await activateModel(modelId)
      if (!result.success) throw new Error(result.error)
    })().catch((error: unknown) =>
      console.warn('[models] the first chat model was not made active', error)
    )
  })
}

/** After a pull: a downloaded model becomes active when nothing of its kind is, so a client that
 *  pulled because a request answered "no model installed" can send that request again as told. */
export async function activateIfFirstOfItsKind(modelId: string): Promise<void> {
  if (!(await emptySlotFor(modelId))) return
  const result = await activateModelFromRequest(modelId)
  writeDiagnosticLog('gateway', 'model_pull.activated', {
    model: modelId,
    success: result.success,
    error: result.error
  })
}
