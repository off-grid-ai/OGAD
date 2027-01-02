// Which grounding specialist Web Use and Computer Use share: the Tasks choice, else the Computer
// Use pick from the Models screen, else the default. Kept apart from the grounder runtime so the
// model manager can read it without loading the runtime. Also the way a task runs when that
// specialist is missing: whoever asks says what is installed, so this never reads the model manager.

import {
  strategyTaskRoles,
  strategyWithoutGrounding,
  type ComputerUseModelStrategy
} from '../../shared/computer-use-settings'
import type { ScreenTaskKind } from '../../shared/remote-screen-privacy'
import { parseRemoteVisionModelId } from '../../shared/remote-vision-server'
import { getActiveModal } from '../active-models'
import { getComputerUseSettings } from '../computer-use-settings'
import { getWebUseSettings } from '../web-use-settings'

const DEFAULT_GROUNDER_MODEL_ID = 'mradermacher/UI-TARS-1.5-7B-GGUF'

export function selectedGrounderModelId(): string {
  return (
    getComputerUseSettings().groundingModelId ??
    getActiveModal('computer_use') ??
    DEFAULT_GROUNDER_MODEL_ID
  )
}

/** The saved strategy, or the way it runs while its grounding specialist is not there. */
export async function strategyThatRuns(
  taskKind: ScreenTaskKind,
  isInstalled: (modelId: string) => Promise<boolean>
): Promise<ComputerUseModelStrategy> {
  const { modelStrategy } = taskKind === 'web_use' ? getWebUseSettings() : getComputerUseSettings()
  if (!strategyTaskRoles(modelStrategy).includes('grounding')) return modelStrategy
  const specialist = selectedGrounderModelId()
  // A model on a server is the server's to answer for, even while it is offline.
  const available = parseRemoteVisionModelId(specialist) !== null || (await isInstalled(specialist))
  return available ? modelStrategy : strategyWithoutGrounding(modelStrategy)
}
