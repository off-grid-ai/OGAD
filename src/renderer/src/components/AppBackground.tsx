import { LivingField } from '@offgrid/operator-ui/operator/alive'
import { useBackgroundDots } from '../ui-background'

/** The main window's dotted background, unless Settings > UI turned it off. */
export function AppBackground(): React.JSX.Element | null {
  return useBackgroundDots() ? <LivingField /> : null
}
