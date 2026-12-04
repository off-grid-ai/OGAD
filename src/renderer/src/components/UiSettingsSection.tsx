import { useEffect, useState } from 'react'
import { Switch } from '@offgrid/operator-ui/operator/animate/switch'
import { SettingsRow } from './SettingsRow'
import {
  animationsOn,
  setAnimations,
  setUiAnimations,
  uiAnimationsOn,
  watchSystemAnimations
} from '../ui-animations'

/** Settings > UI: how much the app moves. */
export function UiSettingsSection(): React.JSX.Element {
  const [allAnimations, setAllAnimations] = useState(animationsOn)
  const [animations, setHoverAnimations] = useState(uiAnimationsOn)
  // Until the person picks, the switch shows what the computer says, live.
  useEffect(() => watchSystemAnimations(setAllAnimations), [])
  return (
    <>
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
