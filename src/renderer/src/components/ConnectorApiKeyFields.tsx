import { useState } from 'react'
import { Eye, EyeSlash } from '@phosphor-icons/react'
import { Segmented } from '@offgrid/operator-ui/operator/segmented'
import { Button } from './ui/button'
import { IconTip } from './IconTip'
import type { ConnectorSignIn } from './connector-sign-in'

const FIELD =
  'w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-600'

/**
 * The sign-in of a custom web server: in the browser when it asks, or with an API key the person
 * pastes. The header is `Authorization` unless the server names another, such as `X-API-Key`.
 */
export function ConnectorApiKeyFields({
  value,
  onChange,
  saved = false
}: {
  value: ConnectorSignIn
  onChange: (value: ConnectorSignIn) => void
  /** A key is already saved: left empty, the field keeps it. */
  saved?: boolean
}): React.JSX.Element {
  const [shown, setShown] = useState(false)
  return (
    <div className="space-y-3">
      <Segmented
        label="Sign-in"
        size="sm"
        className="w-fit"
        value={value.method}
        onValueChange={(method) => onChange({ ...value, method })}
        options={[
          { id: 'browser', label: 'In the browser' },
          { id: 'key', label: 'API key' }
        ]}
      />
      {value.method === 'key' ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[2fr_1fr]">
          <label className="block space-y-1 text-[11px] text-neutral-500">
            API key
            <span className="relative block">
              <input
                type={shown ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                value={value.value}
                onChange={(event) => onChange({ ...value, value: event.target.value })}
                placeholder={saved ? 'Saved. Type a new key to replace it' : undefined}
                className={`${FIELD} pr-10 font-mono`}
              />
              <IconTip label={shown ? 'Hide API key' : 'Show API key'}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={shown ? 'Hide API key' : 'Show API key'}
                  onClick={() => setShown((now) => !now)}
                  className="absolute right-1 top-1/2 -translate-y-1/2 text-neutral-500"
                >
                  {shown ? <EyeSlash className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
              </IconTip>
            </span>
          </label>
          <label className="block space-y-1 text-[11px] text-neutral-500">
            Header
            <input
              autoComplete="off"
              spellCheck={false}
              value={value.header}
              onChange={(event) => onChange({ ...value, header: event.target.value })}
              className={`${FIELD} font-mono`}
            />
          </label>
        </div>
      ) : null}
    </div>
  )
}
