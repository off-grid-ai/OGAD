import { activateModel, getStorageInfo } from './models-manager'
import { llm } from './llm'
import { parseRemoteVisionModelId } from '../shared/remote-vision-server'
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

/** After a pull: a downloaded model becomes active when nothing of its kind is, so a client that
 *  pulled because a request answered "no model installed" can send that request again as told. */
export async function activateIfFirstOfItsKind(modelId: string): Promise<void> {
  const { models } = await getStorageInfo()
  const pulled = models.find((model) => model.id === modelId)
  if (!pulled || pulled.active) return
  const slot = slotOf(pulled.kind)
  if (models.some((model) => model.active && slotOf(model.kind) === slot)) return
  const result = await activateModelFromRequest(modelId)
  writeDiagnosticLog('gateway', 'model_pull.activated', {
    model: modelId,
    success: result.success,
    error: result.error
  })
}
