import { AsyncLocalStorage } from 'node:async_hooks'
import { normalizeBackendPreference } from '@offgrid/models'
import { clearDemotions, invalidateBackendFacts } from './backend-facts-cache'
import { getSetting, saveSetting } from './database'
import {
  BACKEND_MODALITIES,
  backendChoices,
  normalizeBackendPreferences,
  type BackendModality,
  type BackendPreference,
  type BackendPreferences
} from '../shared/backend-preferences'

const KEY = 'runtime:backend-preferences'

export function getBackendPreferences(): BackendPreferences {
  return normalizeBackendPreferences(getSetting<unknown>(KEY, {}), process.platform, process.arch)
}

/** One request's backend choice (a /v1/run plan or pin); the saved setting is untouched. */
const requestPreference = new AsyncLocalStorage<{ modality: BackendModality; preference: BackendPreference }>()

/** Run `fn` with `modality` set to `preference` for this request only. */
export function withRequestBackendPreference<T>(
  modality: BackendModality,
  preference: BackendPreference,
  fn: () => T
): T {
  return requestPreference.run({ modality, preference }, fn)
}

/** The backend this request asked for (a /v1/run plan or pin), or undefined outside one. */
export function requestBackendPreference(modality: BackendModality): BackendPreference | undefined {
  const scoped = requestPreference.getStore()
  return scoped?.modality === modality ? scoped.preference : undefined
}

export function getBackendPreference(modality: BackendModality): BackendPreference {
  const scoped = requestPreference.getStore()
  if (scoped?.modality === modality) return scoped.preference
  return getBackendPreferences()[modality]
}

export function setBackendPreference(
  modality: BackendModality,
  preference: BackendPreference
): BackendPreferences {
  if (
    !BACKEND_MODALITIES.includes(modality) ||
    !backendChoices(modality, process.platform, process.arch).includes(preference)
  ) {
    throw new Error('Invalid model backend setting')
  }
  preference = normalizeBackendPreference(modality, preference)
  const previous = getBackendPreference(modality)
  const next = { ...getBackendPreferences(), [modality]: preference }
  saveSetting(KEY, next)
  if (previous !== preference) {
    invalidateBackendFacts()
    clearDemotions(modality)
  }
  return next
}
