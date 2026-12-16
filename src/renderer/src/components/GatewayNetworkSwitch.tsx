import { useEffect, useState } from 'react'
import { Switch } from '@offgrid/operator-ui/operator/coss/switch'
import { GATEWAY_ON_NETWORK_SETTING } from '@offgrid/core/shared/ports'

/** Whether phones and other computers on your network may use this computer's models. Off keeps
 *  the gateway on this computer only; the app and the browser extension work either way. */
export function GatewayNetworkSwitch(): React.ReactElement {
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    void window.api
      .getSettings()
      .then((settings: Record<string, unknown>) => {
        if (live) setOn(settings[GATEWAY_ON_NETWORK_SETTING] !== false)
      })
      .catch(() => {
        if (live) setOn(true)
      })
    return () => {
      live = false
    }
  }, [])

  const change = (next: boolean): void => {
    const previous = on
    setOn(next)
    setBusy(true)
    void window.api
      .saveSetting(GATEWAY_ON_NETWORK_SETTING, next)
      .catch(() => setOn(previous))
      .finally(() => setBusy(false))
  }

  return (
    <div className="space-y-2 text-xs">
      <label className="flex w-fit cursor-pointer items-center gap-2.5">
        <Switch
          checked={on ?? true}
          disabled={on === null || busy}
          aria-label="Other devices can use these models"
          onCheckedChange={(checked: boolean) => change(checked)}
        />
        <span role="status" className="text-xs text-neutral-300">
          {on === false
            ? 'Only this computer can use these models'
            : 'Other devices on your network can use these models'}
        </span>
      </label>
      <p className="text-[11px] text-neutral-500">
        {on === false
          ? 'Phones and other computers cannot connect. The app and the browser extension still work.'
          : 'Off Grid AI on your phone finds this computer on the same Wi-Fi.'}
      </p>
    </div>
  )
}
