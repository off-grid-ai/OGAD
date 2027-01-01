// Why a chat model is not there, in the app's words. OGAI-E reads the engine and gives the cause as a code with facts;
// what to do about it is said here, because it is done to this app.
import type { LoadFailureCode, LoadFailureFacts } from 'ogai-e'
import { deviceNoun, type DevicePlatform } from '../shared/device'
import { MODEL_UNSUPPORTED_REASON } from '../shared/model-support'

/** Nothing said why. */
export const DID_NOT_START_REASON =
  "The chat model didn't start. Restart it in Settings, or pick a smaller one."

/** It was started again as often as we try. */
export const KEEPS_STOPPING_REASON =
  'The chat model keeps stopping. Pick a smaller one, or restart Off Grid AI.'

export const GPU_STOPPED_REASON = 'The GPU stopped responding.'

type Words = (facts: LoadFailureFacts, platform: DevicePlatform) => string

/** The causes OGAI-E can't word for this app. The rest it says well enough: a chip that is missing, a driver that is too
 *  old. */
const WORDS: Partial<Record<LoadFailureCode, Words>> = {
  engine_outdated: ({ architecture }) =>
    `This model${architecture ? ` (${architecture})` : ''} is too new for this version of Off Grid AI. Update Off Grid AI, or pick another model.`,
  os_too_old: (_, platform) =>
    `The model engine needs a newer version of ${platform === 'darwin' ? 'macOS' : 'the system'} than this ${deviceNoun(platform)} is running.`,
  out_of_memory: (_, platform) =>
    `This model needs more memory than this ${deviceNoun(platform)} has free. Try a smaller one.`,
  missing_library: () => 'A file the model needs to run is missing. Install Off Grid AI again.',
  port_in_use: ({ port }) =>
    `Another program, often a second copy of Off Grid AI, is using what the chat model needs${port ? ` (port ${port})` : ''}. Close it, then restart the chat model in Settings.`,
  gpu_fault: () => GPU_STOPPED_REASON,
  model_unsupported: () => MODEL_UNSUPPORTED_REASON,
  model_missing: () => 'The model file is not where it was. Download it again from Models.',
  model_corrupt: () => 'The model file looks corrupt or incomplete. Re-download it from Models.',
  not_a_chat_model: () => 'This file only works beside another model. Pick a chat model in Models.',
  engine_start_failed: () => DID_NOT_START_REASON,
  model_load_unexplained: () => DID_NOT_START_REASON
}

/** A cause in the app's words, or undefined when OGAI-E's own sentence should stand. */
export const failureWords = (
  code: string,
  facts: LoadFailureFacts = {},
  platform: DevicePlatform = process.platform
): string | undefined => WORDS[code as LoadFailureCode]?.(facts, platform)
