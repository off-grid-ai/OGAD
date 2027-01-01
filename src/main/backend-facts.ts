// OGAI-E's choice of chips (chips.ts) with the person's own setting put to it.
import type { BackendFacts, BackendModality, OnnxDevice } from '@offgrid/models'
import type { ChipPlan } from 'ogai-e'
import { getBackendPreference } from './backend-preferences'
import { chips } from './chips'

type NativeModality = Exclude<BackendModality, 'tts' | 'embeddings'>

export const chipPlan = (modality: NativeModality): Promise<ChipPlan> =>
  chips.plan(modality, getBackendPreference(modality))

/** The chips this work is tried on, in order. */
export const nativeLadder = async (modality: NativeModality): Promise<ChipPlan['steps']> =>
  (await chipPlan(modality)).steps

export const onnxLadder = (modality: 'tts' | 'embeddings'): OnnxDevice[] =>
  chips.small(modality, getBackendPreference(modality))

/** Whether this build has the engine. Looks at files only. */
export const nativeBinaryInstalled = (modality: NativeModality): boolean =>
  chips.hasEngine(modality)

export const backendFacts = (): Promise<BackendFacts> => chips.facts()

/** After a pack install, a driver change or wake. */
export const invalidateBackendFacts = (): void => chips.lookAgain()
