import {
  KeyValue,
  KeyValueAdd,
  KeyValueItem,
  KeyValueKeyInput,
  KeyValueList,
  KeyValueRemove,
  KeyValueValueInput
} from '@offgrid/operator-ui/operator/dice/key-value'
import type { EnvKey } from './connector-sign-in'

/**
 * The API keys a local server reads from its environment, such as `TRELLO_API_KEY`. They are kept
 * in the system's secure storage and handed to this server only.
 */
export function ConnectorEnvFields({
  value,
  onChange,
  savedKeys = []
}: {
  value: EnvKey[]
  onChange: (value: EnvKey[]) => void
  /** Names already saved for this server; their values are never shown. */
  savedKeys?: readonly string[]
}): React.JSX.Element {
  return (
    <div className="space-y-1">
      <p className="text-[11px] text-neutral-500">
        API keys{savedKeys.length > 0 ? ` · saved: ${savedKeys.join(', ')}` : ''}
      </p>
      <KeyValue masked trim={false} value={value} onValueChange={onChange}>
        <KeyValueList>
          {() => (
            <KeyValueItem className="items-center">
              <KeyValueKeyInput
                aria-label="Key name"
                placeholder="API_KEY"
                autoComplete="off"
                className="w-2/5 shrink-0 font-mono text-xs"
              />
              <KeyValueValueInput
                aria-label="Key value"
                placeholder="Value"
                autoComplete="off"
                revealLabel="Show key value"
                hideLabel="Hide key value"
                className="font-mono text-xs"
              />
              <KeyValueRemove aria-label="Remove key" />
            </KeyValueItem>
          )}
        </KeyValueList>
        <KeyValueAdd size="xs">Add key</KeyValueAdd>
      </KeyValue>
    </div>
  )
}
