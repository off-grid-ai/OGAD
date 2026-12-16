/**
 * Which features are switched off, as the app shell needs to know it: the sidebar, the first screen
 * and the guide leave out every screen of a feature that is off. Pro keeps the switches
 * (pro/main/feature-switches.ts) and mirrors them here whenever they change, so the free build,
 * which has no switches, shows everything.
 */
import { useEffect, useState } from 'react'
import {
  DEFAULT_FEATURE_SWITCHES,
  parseFeatureSwitches,
  type FeatureSwitches,
  type SwitchableFeature
} from '@offgrid/features'

export const FEATURE_SWITCHES_KEY = 'feature_switches'
/** Fired on window when the switches change, so the menu follows a change made in Settings. */
export const FEATURE_SWITCHES_EVENT = 'offgrid:feature-switches-changed'

/** The screens each feature owns on this computer. Off, none of them shows. */
export const ROUTES_BY_FEATURE: Readonly<Record<SwitchableFeature, readonly string[]>> = {
  dictation: ['voice'],
  voiceMode: [],
  scribe: ['scribe'],
  vault: ['vault'],
  clipboard: ['clipboard'],
  notes: ['notes'],
  meetings: ['meetings'],
  day: ['day', 'reflect', 'replay', 'search'],
  images: ['images'],
  video: ['video'],
  assistant: ['explore', 'tasks']
}

/** True when the screen belongs to a feature that is switched off. */
export function routeSwitchedOff(route: string, switches: FeatureSwitches): boolean {
  return (Object.keys(ROUTES_BY_FEATURE) as SwitchableFeature[]).some(
    (id) => !switches[id] && ROUTES_BY_FEATURE[id].includes(route)
  )
}

export function loadFeatureSwitches(): FeatureSwitches {
  try {
    return parseFeatureSwitches(JSON.parse(localStorage.getItem(FEATURE_SWITCHES_KEY) ?? 'null'))
  } catch {
    return DEFAULT_FEATURE_SWITCHES
  }
}

/** Pro calls this with the switches main keeps; the shell redraws only when something changed. */
export function saveFeatureSwitches(switches: FeatureSwitches): void {
  const next = JSON.stringify(parseFeatureSwitches(switches))
  if (localStorage.getItem(FEATURE_SWITCHES_KEY) === next) return
  localStorage.setItem(FEATURE_SWITCHES_KEY, next)
  window.dispatchEvent(new Event(FEATURE_SWITCHES_EVENT))
}

/** The switches as last mirrored, kept current. */
export function useFeatureSwitchesView(): FeatureSwitches {
  const [switches, setSwitches] = useState(loadFeatureSwitches)
  useEffect(() => {
    const update = (): void => setSwitches(loadFeatureSwitches())
    window.addEventListener(FEATURE_SWITCHES_EVENT, update)
    window.addEventListener('storage', update)
    return () => {
      window.removeEventListener(FEATURE_SWITCHES_EVENT, update)
      window.removeEventListener('storage', update)
    }
  }, [])
  return switches
}
