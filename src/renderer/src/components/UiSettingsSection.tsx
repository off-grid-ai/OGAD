import { useEffect, useState } from 'react'
import { Minus, Plus } from '@phosphor-icons/react'
import { Switch } from '@offgrid/operator-ui/operator/animate/switch'
import { SettingsRow } from './SettingsRow'
import { Button } from './ui/button'
import { IconTip } from './IconTip'
import { isMac } from '@renderer/lib/device'
import { ZOOM_MAX_LEVEL, ZOOM_MIN_LEVEL, zoomPercent } from '../../../shared/window-zoom'
import {
  animationsOn,
  setAnimations,
  setUiAnimations,
  uiAnimationsOn,
  watchSystemAnimations
} from '../ui-animations'
import { backgroundDotsOn, setBackgroundDots } from '../ui-background'

const MOD = isMac() ? '⌘' : 'Ctrl'

/** The saved zoom level, kept current when the keys, the wheel or the menu change it. */
function useZoomLevel(): number {
  const [level, setLevel] = useState(0)
  useEffect(() => {
    void window.api.zoom.get().then(setLevel)
    return window.api.zoom.onChange(setLevel)
  }, [])
  return level
}

/** − 110% + : the size of everything in the app, with the keys that do the same on hover. */
function SizeControl(): React.JSX.Element {
  const level = useZoomLevel()
  return (
    <div className="flex items-center gap-1">
      <IconTip label={`Smaller (${MOD} −)`}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Smaller"
          disabled={level <= ZOOM_MIN_LEVEL}
          onClick={() => void window.api.zoom.step(-1)}
        >
          <Minus aria-hidden />
        </Button>
      </IconTip>
      <IconTip label={`Reset to 100% (${MOD} 0)`}>
        <button
          type="button"
          aria-label={`Size ${zoomPercent(level)}%. Reset to 100%`}
          className="w-14 rounded-md py-1 text-center font-mono text-xs tabular-nums text-neutral-300 hover:bg-neutral-800"
          onClick={() => void window.api.zoom.step(0)}
        >
          {zoomPercent(level)}%
        </button>
      </IconTip>
      <IconTip label={`Larger (${MOD} +)`}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Larger"
          disabled={level >= ZOOM_MAX_LEVEL}
          onClick={() => void window.api.zoom.step(1)}
        >
          <Plus aria-hidden />
        </Button>
      </IconTip>
    </div>
  )
}

/** Settings > UI: how big the app is and how much it moves. */
export function UiSettingsSection(): React.JSX.Element {
  const [allAnimations, setAllAnimations] = useState(animationsOn)
  const [animations, setHoverAnimations] = useState(uiAnimationsOn)
  const [dots, setDots] = useState(backgroundDotsOn)
  // Until the person picks, the switch shows what the computer says, live.
  useEffect(() => watchSystemAnimations(setAllAnimations), [])
  return (
    <>
      <SettingsRow
        label="Size"
        hint={`Text and everything else in the app. 100% is the default. ${MOD} + and ${MOD} − or ${MOD} and scroll do the same.`}
        inline
      >
        <SizeControl />
      </SettingsRow>
      <SettingsRow
        label="Dotted background"
        hint="The dots behind every screen. Turn them off for a plain background that makes text easier to read."
        controlId="ui-background-dots"
        inline
      >
        <Switch
          id="ui-background-dots"
          checked={dots}
          onCheckedChange={(on) => {
            setDots(on)
            setBackgroundDots(on)
          }}
        />
      </SettingsRow>
      <SettingsRow
        label="Animations"
        hint="The moving background, pulses, shimmer and transitions. Follows your computer until you pick."
        controlId="motion-animations"
        inline
      >
        <Switch
          id="motion-animations"
          checked={allAnimations}
          onCheckedChange={(on) => {
            setAllAnimations(on)
            setAnimations(on)
          }}
        />
      </SettingsRow>
      <SettingsRow
        label="Hover and click animations"
        hint="Buttons and cards lift, press in and glow as you use them."
        controlId="ui-animations"
        inline
      >
        <Switch
          id="ui-animations"
          checked={animations}
          onCheckedChange={(on) => {
            setHoverAnimations(on)
            setUiAnimations(on)
          }}
        />
      </SettingsRow>
    </>
  )
}
