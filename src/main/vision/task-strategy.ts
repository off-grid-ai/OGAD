// How a screen task runs, decided once when it starts (the task gate) and read by every screen that names a task's
// models. The saved choice is never changed: with its pointing model gone, a task runs the way it can, and says so.
import {
  strategyTaskRoles,
  strategyWithoutGrounding,
  type ComputerUseModelStrategy
} from '../../shared/computer-use-settings'
import type { ScreenTaskKind } from '../../shared/remote-screen-privacy'
import { parseRemoteVisionModelId } from '../../shared/remote-vision-server'
import { getComputerUseSettings } from '../computer-use-settings'
import { llm } from '../llm'
import { resolveComputerUseModelArtifact } from '../models-manager'
import { getWebUseSettings } from '../web-use-settings'
import { selectedGrounderModelId } from './grounder-selection'
import { getActiveRemoteVisionServer } from './remote-vision-server'

/** A model on a server is the server's to answer for, even while it is offline. */
async function groundingModelAvailable(): Promise<boolean> {
  const modelId = selectedGrounderModelId()
  return (
    parseRemoteVisionModelId(modelId) !== null ||
    (await resolveComputerUseModelArtifact(modelId)) !== null
  )
}

export async function taskModelStrategy(
  taskKind: ScreenTaskKind
): Promise<ComputerUseModelStrategy> {
  const { modelStrategy } = taskKind === 'web_use' ? getWebUseSettings() : getComputerUseSettings()
  return !strategyTaskRoles(modelStrategy).includes('grounding') ||
    (await groundingModelAvailable())
    ? modelStrategy
    : strategyWithoutGrounding(modelStrategy)
}

/** Why a task cannot start with the chosen models, and what to do about it. Undefined when it can. */
export function taskStartBlocker(
  taskKind: ScreenTaskKind,
  strategy: ComputerUseModelStrategy
): string | undefined {
  // Web pages are read as text, and Accessibility reads controls as text: only a task that starts
  // from the screen needs Chat to see it.
  const { enabledRails } = getComputerUseSettings()
  const startsFromScreen =
    taskKind === 'computer_use' &&
    enabledRails.includes('vision') &&
    (strategy === 'text_plus_specialist' ||
      (strategy === 'same_as_chat' && !enabledRails.includes('ax')))
  if (!startsFromScreen || getActiveRemoteVisionServer()) return undefined
  const model = llm.activeModelArtifacts()
  if (!model || (model.projectorFile && model.availableFiles.includes(model.projectorFile)))
    return undefined
  return 'The chat model can’t read pictures, so it can’t see your screen. Open Models and choose a chat model that reads pictures, then try again.'
}
