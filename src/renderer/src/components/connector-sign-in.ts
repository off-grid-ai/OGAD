/** How a web server signs a person in, as the form holds it until it is saved. */
export interface ConnectorSignIn {
  method: 'browser' | 'key'
  header: string
  value: string
}

export const BROWSER_SIGN_IN: ConnectorSignIn = {
  method: 'browser',
  header: 'Authorization',
  value: ''
}

export interface EnvKey {
  id: string
  key: string
  value: string
}

/** The keys as the connector receives them: whole rows only. */
export function enteredEnvKeys(rows: readonly EnvKey[]): Record<string, string> {
  return Object.fromEntries(
    rows.filter((row) => row.key.trim() && row.value).map((row) => [row.key.trim(), row.value])
  )
}
