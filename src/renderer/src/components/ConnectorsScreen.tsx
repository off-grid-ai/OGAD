import { useEffect, useMemo, useState, useCallback, useRef, type ReactElement } from 'react'
import { FEATURE_NAMES } from '@offgrid/features'
import { ConnectorPullQueryField } from './ConnectorPullQueryField'
import { flow } from '@renderer/lib/analytics'
import { ConnectorSecretsForm } from './ConnectorSecretsForm'
import { ConnectorOwnAppSteps } from './ConnectorOwnAppSteps'
import { ConnectorApiKeyFields } from './ConnectorApiKeyFields'
import { ConnectorEnvFields } from './ConnectorEnvFields'
import {
  BROWSER_SIGN_IN,
  enteredEnvKeys,
  type ConnectorSignIn,
  type EnvKey
} from './connector-sign-in'
import {
  IconLoader2,
  IconPlus,
  IconTrash,
  IconPlugConnected,
  IconAlertTriangle,
  IconCircleCheck,
  IconRefresh,
  IconChevronRight,
  IconChevronLeft,
  IconPencil,
  IconX
} from '@tabler/icons-react'
import {
  CONNECTOR_CATALOG,
  LEGACY_STDIO_SECRETS,
  CATEGORY_ORDER,
  setupHintFor,
  type CatalogEntry
} from './connectorCatalog'
import slackLogo from '@/assets/logos/slack.svg'
import chimeLogo from '@/assets/logos/chime-scheduler.svg'
import rightSuiteLogo from '@/assets/logos/right-suite.svg'
import alfredLogo from '@/assets/logos/alfred.png'
import { ConnectorAbout, ConnectorAboutPanel } from './ConnectorAbout'
import { getSlot, SLOTS } from '@/bootstrap/slotRegistry'
import { useRendererEntitlement } from '@/bootstrap/useRendererEntitlement'
import { QuickConnections } from './QuickConnections'
import { QUICK_CONNECTION_IDS } from './quickConnectionCatalog'
import { CONNECTIONS_CHANGED_EVENT } from './useQuickConnection'
import { Segmented } from '@offgrid/operator-ui/operator/segmented'
import { PageShell } from './PageShell'
import { FailureNotice } from './FailureNotice'
import { Button } from './ui/button'
import { GlyphSwap, IconTip } from './IconTip'
import { Skeleton } from '@offgrid/operator-ui/operator/coss/skeleton'
import { Switch } from '@offgrid/operator-ui/operator/animate/switch'
import { Checkbox } from '@offgrid/operator-ui/operator/animate/checkbox'
import { AnimatePresence, motion } from 'motion/react'
import {
  TagsInput,
  TagsInputInput,
  TagsInputItem,
  TagsInputLabel,
  TagsInputList
} from '@offgrid/operator-ui/operator/dice/tags-input'

// Brands Simple Icons dropped (trademark) or never carried → bundled local logos, keyed by catalog id.
const LOGO_OVERRIDE: Record<string, string> = {
  slack: slackLogo,
  'chime-scheduler': chimeLogo,
  'right-suite': rightSuiteLogo,
  alfred: alfredLogo
}

// BYO-OAuth setup form (e.g. Google client_id/secret) injected by pro. In the
// free build the slot is empty and this renders nothing. Reports whether the
// client is configured so the card can gate its Connect button.
function ConnectorSetup({
  entry,
  onReadyChange
}: {
  entry: CatalogEntry
  onReadyChange: (ready: boolean) => void
}): ReactElement | null {
  const Slot = getSlot(SLOTS.connectorSetup)
  if (entry.oauthClient !== 'byo' || !Slot) return null
  // The Pro slot is registered at runtime after the core bundle loads, so it must be resolved here.
  // eslint-disable-next-line react-hooks/static-components
  return <Slot entry={entry} onReadyChange={onReadyChange} />
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = (window as any).api

interface Connector {
  id: number
  name: string
  transport: 'stdio' | 'http'
  command: string | null
  args: string | null
  env_keys?: string | null
  url: string | null
  enabled: number
  status: string
  status_detail: string | null
  /** Read live when asked; never synced into memory. */
  liveOnly?: boolean
  /** The header its saved API key goes in; null when it signs in through the browser. */
  apiKeyHeader?: string | null
  tools: string | null
  last_synced: number | null
  synced_count: number | null
}

// Brand logos from Simple Icons (CC0), kept in the app: fetched from the web, they would tell another
// company each time this screen opens. One without a file falls back to the colored letter badge.
const LOGOS = import.meta.glob<string>('../assets/logos/connectors/*.svg', {
  eager: true,
  query: '?url',
  import: 'default'
})
const LOGO_SLUGS: Record<string, string> = {
  gmail: 'gmail',
  'google-calendar': 'googlecalendar',
  outlook: 'microsoftoutlook',
  slack: 'slack',
  discord: 'discord',
  zoom: 'zoom',
  whatsapp: 'whatsapp',
  notion: 'notion',
  confluence: 'confluence',
  coda: 'coda',
  obsidian: 'obsidian',
  linear: 'linear',
  jira: 'jira',
  asana: 'asana',
  clickup: 'clickup',
  trello: 'trello',
  monday: 'mondaydotcom',
  shortcut: 'shortcut',
  github: 'github',
  gitlab: 'gitlab',
  sentry: 'sentry',
  vercel: 'vercel',
  cloudflare: 'cloudflare',
  stripe: 'stripe',
  pagerduty: 'pagerduty',
  postgres: 'postgresql',
  figma: 'figma',
  canva: 'canva',
  posthog: 'posthog',
  amplitude: 'amplitude',
  mixpanel: 'mixpanel',
  intercom: 'intercom',
  hubspot: 'hubspot',
  salesforce: 'salesforce',
  attio: 'attio',
  'google-drive': 'googledrive',
  airtable: 'airtable',
  dropbox: 'dropbox',
  zapier: 'zapier'
}

/** Marks drawn in plain black: turned white on the dark theme, where they disappeared. */
const BLACK_LOGOS = new Set(['vercel', 'github', 'notion'])

/** Where a custom server lives, in a word: its host for a web server, its program for a local one.
 *  The full address (paths, query strings) and argument list stay in Edit. */
/**
 * A connection whose catalog entry is still a preview stays off: no switch, no bulk on.
 * A verified internal local provider can supply working tools without that third-party server.
 */
function isPreviewOnly(c: Pick<Connector, 'name' | 'tools' | 'url'>): boolean {
  const cat = CONNECTOR_CATALOG.find((x) => x.name === c.name)
  return (
    cat != null && !cat.ready && !(c.tools && c.tools !== '[]' && c.url?.startsWith('offgrid-'))
  )
}

function serverHost(connector: Pick<Connector, 'transport' | 'url' | 'command'>): string {
  if (connector.transport === 'http') {
    try {
      return new URL(connector.url ?? '').hostname
    } catch {
      return ''
    }
  }
  return (connector.command ?? '').split(/[\\/]/).pop() ?? ''
}

/** A tool's id as words: `search_messages` reads "Search messages". */
function toolLabel(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name
}

// How to obtain credentials for token-based connectors (shown in the connect form).

// Turn raw transport errors into something human.
function cleanError(detail: string): string {
  const d = detail || ''
  if (
    /invalid_token|Missing or invalid access token|401|unauthorized|Authorization required/i.test(d)
  )
    return 'Sign-in required — click Test to authorize in your browser.'
  if (/<!DOCTYPE html|<html|404|not found/i.test(d)) return 'Endpoint not reachable.'
  if (/ENOTFOUND|ECONNREFUSED|fetch failed|network/i.test(d)) return 'Could not reach the server.'
  return d.length > 140 ? d.slice(0, 140) + '…' : d
}

/** What the main process said, without the wrapper Electron puts around it. */
const reasonOf = (error: unknown, fallback: string): string =>
  error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    : fallback

function Badge({
  id,
  color,
  letter
}: {
  id: string
  color: string
  letter: string
}): React.ReactElement {
  const slug = LOGO_SLUGS[id]
  const override = LOGO_OVERRIDE[id]
  const [failed, setFailed] = useState(false)
  const src = override ?? LOGOS[`../assets/logos/connectors/${slug}.svg`]
  if (src && !failed) {
    return (
      <div className="flex h-9 w-9 shrink-0 items-center justify-center">
        <img
          src={src}
          alt=""
          className={BLACK_LOGOS.has(id) ? 'connection-app-logo' : 'h-7 w-7 object-contain'}
          onError={() => setFailed(true)}
        />
      </div>
    )
  }
  const dark = color.toLowerCase() === '#ffffff'
  return (
    <div
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-sm font-bold"
      style={{ backgroundColor: color, color: dark ? '#111' : '#fff' }}
    >
      {letter}
    </div>
  )
}

interface ConnectorConnectControlsProps {
  entry: CatalogEntry
  byoReady: boolean
  connecting: boolean
  error: string
  onConnect: () => void
  onCancel: () => void
  /** The one action of its surface (the details panel): filled, not outlined. */
  primary?: boolean
}

function ConnectorConnectControls({
  entry,
  byoReady,
  connecting,
  error,
  onConnect,
  onCancel,
  primary = false
}: Readonly<ConnectorConnectControlsProps>): ReactElement {
  const byoBlocked = entry.oauthClient === 'byo' && !byoReady
  const isAuthorizing = connecting && entry.auth === 'oauth'
  const progressLabel = isAuthorizing ? 'Authorize in browser…' : 'Connecting…'

  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <div className="flex gap-1">
        <button
          onClick={onConnect}
          disabled={byoBlocked || connecting}
          title={
            byoBlocked
              ? 'Set up your Google client first'
              : entry.auth === 'oauth'
                ? 'Opens your browser to sign in'
                : undefined
          }
          className={`flex items-center gap-1 rounded-md border px-3 text-xs transition-all duration-150 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 ${
            primary
              ? 'h-8 border-transparent bg-green-500 text-neutral-950 hover:bg-green-400'
              : 'h-7 border-neutral-700 text-neutral-200 hover:border-green-500 hover:text-green-500 disabled:hover:border-neutral-700 disabled:hover:text-neutral-200'
          }`}
        >
          {connecting ? (
            <>
              <IconLoader2 className="h-3.5 w-3.5 animate-spin" /> {progressLabel}
            </>
          ) : (
            <>
              <IconPlugConnected className="h-3.5 w-3.5" /> Connect
            </>
          )}
        </button>
        {isAuthorizing && (
          <button
            type="button"
            onClick={onCancel}
            aria-label="Cancel authorization"
            title="Cancel authorization"
            className="flex size-8 shrink-0 items-center justify-center rounded-md border border-neutral-700 text-neutral-400 transition-colors hover:border-red-500 hover:text-red-400"
          >
            <IconX className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {error && <p className="text-right text-xs leading-relaxed text-red-400/80">{error}</p>}
    </div>
  )
}

async function removePendingConnector(id: number | undefined): Promise<void> {
  if (id == null) return
  await api.mcpRemove?.(id)
}

/**
 * Clear away a failed attempt's connector, unless the user edited it meanwhile: then it is theirs
 * and stays. Returns whether it was cleared.
 */
async function removeFailedConnector(
  id: number | undefined,
  entry: CatalogEntry
): Promise<boolean> {
  if (id == null) return true
  const row = ((await api.mcpList?.()) ?? []).find((c: Connector) => c.id === id)
  const edited =
    row &&
    (row.name !== entry.name ||
      (row.url ?? null) !== (entry.url ?? null) ||
      (row.command ?? null) !== (entry.command ?? null))
  if (edited) return false
  await removePendingConnector(id)
  return true
}

async function persistConnectorSecrets(
  id: number | undefined,
  secretValues: Record<string, string>
): Promise<void> {
  if (id == null) return
  // Saved and recorded as what the connector receives, in one place (main/mcp.ts).
  await api.mcpSetSecrets?.(id, secretValues)
}

interface ConnectionOutcome {
  connected: boolean
  error?: string
}

async function settleConnectionAttempt(
  id: number | undefined,
  entry: CatalogEntry,
  cancelled: boolean,
  result: { ok?: boolean; error?: string } | undefined
): Promise<ConnectionOutcome> {
  if (cancelled) {
    await removePendingConnector(id)
    return { connected: false }
  }
  if (result?.ok) return { connected: true }
  if (!(await removeFailedConnector(id, entry))) return { connected: false }
  return { connected: false, error: cleanError(result?.error ?? 'Could not connect') }
}

/**
 * A stdio server's arguments as tags, in order, repeats kept (`--allow a --allow b`). The stored
 * form stays the space-separated string the save path splits on whitespace, so a tag is one
 * argument: space finishes it, a pasted line splits on spaces, and text left in the field is kept
 * when it loses focus.
 */
function ArgsTagsField({
  value,
  onChange,
  label,
  placeholder
}: {
  value: string
  onChange: (value: string) => void
  label?: string
  placeholder?: string
}): ReactElement {
  const args = value.trim() ? value.trim().split(/\s+/) : []
  return (
    <TagsInput
      allowDuplicates
      value={args}
      onValueChange={(next) => onChange(next.join(' '))}
      delimiter=" "
      addOnPaste
      blurBehavior="add"
      className="w-full gap-1"
    >
      {label ? (
        <TagsInputLabel className="text-xs font-normal text-neutral-500">{label}</TagsInputLabel>
      ) : null}
      <TagsInputList className="min-h-9 border-neutral-800 bg-neutral-950 px-2 py-2 transition-[border-color,box-shadow] duration-300 focus-within:border-neutral-600 focus-within:ring-0">
        {args.map((arg, index) => (
          <TagsInputItem
            key={`${index}:${arg}`}
            value={arg}
            index={index}
            className="animate-[og-rise_420ms_var(--og-ease-spring)_both] rounded-md border-neutral-700 py-0.5 pl-2 font-mono text-xs text-neutral-200"
          >
            {arg}
          </TagsInputItem>
        ))}
        <TagsInputInput
          placeholder={placeholder}
          className="min-w-24 px-1 text-sm text-neutral-200"
        />
      </TagsInputList>
    </TagsInput>
  )
}

export function ConnectorsScreen(): ReactElement {
  const [items, setItems] = useState<Connector[]>([])
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(false)
  const [testingId, setTestingId] = useState<number | null>(null)
  const [syncingId, setSyncingId] = useState<number | null>(null)
  const [syncMsg, setSyncMsg] = useState<string>('')
  const [detailId, setDetailId] = useState<number | null>(null)
  const [tab, setTab] = useState<'all' | 'connected' | 'disconnected'>('all')
  // Syncing a connector into memory, and the list of what was synced, are answered by Pro only.
  const { isPro } = useRendererEntitlement()
  const [syncedItems, setSyncedItems] = useState<
    { id: number; summary: string; ts: string; url: string | null }[]
  >([])
  // Every connector being connected now: several can wait for sign-in at once.
  const [connecting, setConnecting] = useState<ReadonlySet<string>>(new Set())
  const pendingConnectorIds = useRef(new Map<string, number>())
  const connectsInFlight = useRef(new Set<string>())
  const cancelledConnections = useRef(new Set<string>())
  const [errorFor, setErrorFor] = useState<Record<string, string>>({})
  const [tokenFor, setTokenFor] = useState<CatalogEntry | null>(null)
  const [aboutFor, setAboutFor] = useState<CatalogEntry | null>(null)
  // Whether a BYO-OAuth connector has its client configured yet (reported by the
  // setup slot). Connect stays gated until it's true — no OAuth without a client.
  const [byoReady, setByoReady] = useState<Record<string, boolean>>({})

  // edit + remove in the detail view
  const [editing, setEditing] = useState(false)
  const [edit, setEdit] = useState({ name: '', url: '', command: '', args: '' })
  const [editError, setEditError] = useState('')
  const [changingToken, setChangingToken] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)

  // custom form
  const [name, setName] = useState('')
  const [transport, setTransport] = useState<'stdio' | 'http'>('http')
  const [url, setUrl] = useState('')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [signIn, setSignIn] = useState<ConnectorSignIn>(BROWSER_SIGN_IN)
  const [addError, setAddError] = useState('')
  const [savingCustom, setSavingCustom] = useState(false)
  const [envKeys, setEnvKeys] = useState<EnvKey[]>([])
  const [editEnvKeys, setEditEnvKeys] = useState<EnvKey[]>([])
  const [editSignIn, setEditSignIn] = useState<ConnectorSignIn>(BROWSER_SIGN_IN)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setItems((await api.mcpList?.()) ?? [])
    } finally {
      setLoading(false)
    }
  }, [])
  // The connector funnel opens with this screen.
  useEffect(() => {
    flow.start('connector_add')
    flow.step('connector_add', 'opened')
  }, [])
  useEffect(() => {
    void load()
    const changed = (): void => {
      void load()
    }
    window.addEventListener(CONNECTIONS_CHANGED_EVENT, changed)
    return () => window.removeEventListener(CONNECTIONS_CHANGED_EVENT, changed)
  }, [load])

  // One way out of a connector's detail, shared by the back button and Escape.
  const closeDetail = useCallback((): void => {
    setDetailId(null)
    setEditing(false)
    setChangingToken(false)
    setConfirmRemove(false)
    void load()
  }, [load])
  useEffect(() => {
    if (detailId == null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // Escape first dismisses what is open inside the detail (edit form, remove question).
      if (editing || confirmRemove || changingToken) {
        setEditing(false)
        setConfirmRemove(false)
        setChangingToken(false)
        return
      }
      closeDetail()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detailId, editing, confirmRemove, changingToken, closeDetail])

  // The gallery is every ready catalog connector that is not installed and not offered as a
  // direct account connection. One still waiting for sign-in keeps its card, with its Cancel.
  const gallery = useMemo(() => {
    const installed = new Set(items.map((i) => i.name.toLowerCase()))
    const direct = Boolean(getSlot(SLOTS.quickConnectionProviders))
    return CONNECTOR_CATALOG.filter(
      (e) =>
        e.ready &&
        !QUICK_CONNECTION_IDS.includes(e.id) &&
        !(direct && ['gmail', 'google-calendar'].includes(e.id)) &&
        (connecting.has(e.id) || !installed.has(e.name.toLowerCase()))
    )
  }, [items, connecting])

  const doConnect = async (
    entry: CatalogEntry,
    secretVals: Record<string, string>
  ): Promise<void> => {
    // One attempt per connector: a second would overwrite the first's pending id and cleanup.
    if (connectsInFlight.current.has(entry.id)) return
    connectsInFlight.current.add(entry.id)
    setConnecting((ids) => new Set(ids).add(entry.id))
    cancelledConnections.current.delete(entry.id)
    setErrorFor((p) => ({ ...p, [entry.id]: '' }))
    flow.step('connector_add', 'connector_picked', entry.id)
    let id: number | undefined
    try {
      id = await api.mcpAdd?.({
        name: entry.name,
        transport: entry.transport,
        url: entry.url,
        command: entry.command,
        args: entry.args,
        envKeys: entry.secrets?.map((s) => s.key)
      })
      if (id != null) pendingConnectorIds.current.set(entry.id, id)
      if (cancelledConnections.current.has(entry.id)) {
        await removePendingConnector(id)
        flow.finish('connector_add', 'cancelled')
        return
      }
      await persistConnectorSecrets(id, secretVals)
      const res = await api.mcpTest?.(id)
      const outcome = await settleConnectionAttempt(
        id,
        entry,
        cancelledConnections.current.has(entry.id),
        res
      )
      if (outcome.connected) {
        flow.step('connector_add', 'authorised')
        flow.finish('connector_add', 'done')
        // Truly connected → it moves into "Connected" and out of the gallery.
        // The secrets form closes with the card, and the typed secrets go with it.
        setTokenFor(null)
      } else if (outcome.error) {
        flow.finish('connector_add', 'failed', 'connect_failed')
        setErrorFor((p) => ({ ...p, [entry.id]: outcome.error ?? '' }))
      } else {
        flow.finish('connector_add', 'cancelled')
      }
    } catch (e) {
      if (cancelledConnections.current.has(entry.id)) await removePendingConnector(id)
      else await removeFailedConnector(id, entry)
      if (cancelledConnections.current.has(entry.id)) flow.finish('connector_add', 'cancelled')
      else flow.finish('connector_add', 'failed', 'connect_failed')
      if (!cancelledConnections.current.has(entry.id)) {
        setErrorFor((p) => ({
          ...p,
          [entry.id]: e instanceof Error ? e.message : 'Could not connect'
        }))
      }
    } finally {
      connectsInFlight.current.delete(entry.id)
      pendingConnectorIds.current.delete(entry.id)
      cancelledConnections.current.delete(entry.id)
      setConnecting((ids) => new Set([...ids].filter((other) => other !== entry.id)))
      load()
    }
  }

  const cancelConnect = async (entryId: string): Promise<void> => {
    cancelledConnections.current.add(entryId)
    const connectorId = pendingConnectorIds.current.get(entryId)
    if (connectorId == null) return
    try {
      await api.mcpRemove?.(connectorId)
    } catch {
      // The in-flight connect owns final cleanup and will restore the card state.
    }
  }

  const onConnect = (entry: CatalogEntry): void => {
    // A token to paste, or the keys of your own app (Slack): ask for them before connecting.
    if (entry.secrets?.length) {
      setTokenFor(entry)
    } else {
      void doConnect(entry, {})
    }
  }

  const connectControls = (entry: CatalogEntry, primary = false): ReactElement => (
    <ConnectorConnectControls
      entry={entry}
      byoReady={Boolean(byoReady[entry.id])}
      connecting={connecting.has(entry.id)}
      error={errorFor[entry.id] ?? ''}
      onConnect={() => onConnect(entry)}
      onCancel={() => void cancelConnect(entry.id)}
      primary={primary}
    />
  )

  const addCustom = async (): Promise<void> => {
    if (!name.trim() || savingCustom) return
    const withKey = transport === 'http' && signIn.method === 'key'
    if (withKey && !signIn.value.trim()) {
      setAddError('Paste the API key, or sign in through the browser.')
      return
    }
    setAddError('')
    setSavingCustom(true)
    // A connector the user typed in is always `custom`: its name never leaves.
    flow.step('connector_add', 'connector_picked', 'custom')
    let id: number | undefined
    try {
      id = await api.mcpAdd?.({
        name: name.trim(),
        transport,
        url: transport === 'http' ? url.trim() : undefined,
        command: transport === 'stdio' ? command.trim() : undefined,
        args: transport === 'stdio' && args.trim() ? args.trim().split(/\s+/) : undefined
      })
      if (withKey) {
        await api.mcpSetApiKey?.(id, { header: signIn.header, value: signIn.value })
        // Nothing more to ask the person for, so the new connector is checked straight away. A
        // failure shows on the connector itself, with the key to change.
        await api.mcpTest?.(id)
      } else if (transport === 'stdio') {
        await persistConnectorSecrets(id, enteredEnvKeys(envKeys))
      }
    } catch (e) {
      await removePendingConnector(id)
      flow.finish('connector_add', 'failed', 'connect_failed')
      setAddError(reasonOf(e, 'Could not add the connector.'))
      return
    } finally {
      setSavingCustom(false)
      void load()
    }
    flow.finish('connector_add', 'done')
    setName('')
    setUrl('')
    setCommand('')
    setArgs('')
    setSignIn(BROWSER_SIGN_IN)
    setEnvKeys([])
    setAdding(false)
    if (withKey && id != null) setDetailId(id)
  }

  const test = async (id: number): Promise<void> => {
    setTestingId(id)
    try {
      await api.mcpTest?.(id)
    } finally {
      setTestingId(null)
      load()
    }
  }
  // On/Off changes what every connections view shows (Quick connections too): tell them all,
  // and this screen reloads on the same event.
  const connectionsChanged = (): void => {
    window.dispatchEvent(new Event(CONNECTIONS_CHANGED_EVENT))
  }
  const toggle = async (id: number, enabled: boolean): Promise<void> => {
    await api.mcpSetEnabled?.(id, enabled)
    connectionsChanged()
  }
  // Pick several connections and turn them on or off at once.
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<Set<number>>(() => new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const switchable = items.filter((c) => !isPreviewOnly(c))
  // Picked rows that still exist: a connection removed meanwhile no longer counts.
  const pickedCount = switchable.filter((c) => picked.has(c.id)).length
  const pick = (id: number, on: boolean): void =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const endSelecting = (): void => {
    setSelecting(false)
    setPicked(new Set())
  }
  const setPickedEnabled = async (enabled: boolean): Promise<void> => {
    setBulkBusy(true)
    try {
      // Only what can be switched: a preview connection never turns on from here.
      const ids = new Set(switchable.map((c) => c.id))
      await Promise.all(
        [...picked].filter((id) => ids.has(id)).map((id) => api.mcpSetEnabled?.(id, enabled))
      )
    } finally {
      setBulkBusy(false)
      endSelecting()
      connectionsChanged()
    }
  }
  const remove = async (id: number): Promise<void> => {
    await api.mcpRemove?.(id)
    load()
  }
  const startEdit = (c: Connector): void => {
    setEdit({
      name: c.name,
      url: c.url ?? '',
      command: c.command ?? '',
      args: c.args ? (JSON.parse(c.args) as string[]).join(' ') : ''
    })
    setEditSignIn(
      c.apiKeyHeader ? { method: 'key', header: c.apiKeyHeader, value: '' } : BROWSER_SIGN_IN
    )
    setEditEnvKeys([])
    setEditError('')
    setChangingToken(false)
    setConfirmRemove(false)
    setEditing(true)
  }
  const saveEdit = async (c: Connector): Promise<void> => {
    setEditError('')
    // A connector with a saved key keeps its key fields, even when renamed to a catalog name.
    const custom =
      c.transport === 'http' &&
      (Boolean(c.apiKeyHeader) || !CONNECTOR_CATALOG.some((x) => x.name === c.name))
    const key = custom && editSignIn.method === 'key' ? editSignIn : null
    const newKey = Boolean(key?.value.trim())
    const moved = edit.url.trim() !== c.url
    // The saved key belongs to the old address and header, so a change to either asks for it again.
    if (key && !newKey && (moved || key.header.trim() !== c.apiKeyHeader)) {
      setEditError('Paste the API key for this address and header.')
      return
    }
    // Check the header before anything is saved, so a refused one changes nothing.
    if (key && newKey) {
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(key.header.trim() || 'Authorization')) {
        setEditError('That header name is not valid.')
        return
      }
      if (!/^[\x20-\x7e]+$/.test(key.value.trim())) {
        setEditError('Enter the API key on one line.')
        return
      }
    }
    try {
      await api.mcpUpdate?.(
        c.id,
        c.transport === 'http'
          ? { name: edit.name, url: edit.url }
          : {
              name: edit.name,
              command: edit.command,
              args: edit.args.trim() ? edit.args.trim().split(/\s+/) : []
            }
      )
      if (key && newKey) {
        await api.mcpSetApiKey?.(c.id, { header: key.header, value: key.value })
      } else if (custom && !key && c.apiKeyHeader) {
        await api.mcpSetApiKey?.(c.id, null)
      }
      const newEnvKeys = enteredEnvKeys(editEnvKeys)
      if (c.transport === 'stdio' && Object.keys(newEnvKeys).length > 0) {
        await persistConnectorSecrets(c.id, newEnvKeys)
      }
      setEditing(false)
      window.dispatchEvent(new Event(CONNECTIONS_CHANGED_EVENT))
      if (newKey) await test(c.id)
      else load()
    } catch (e) {
      setEditError(reasonOf(e, 'Could not save the changes.'))
    }
  }
  const changeToken = async (id: number, values: Record<string, string>): Promise<void> => {
    setTestingId(id)
    try {
      await persistConnectorSecrets(id, values)
      await api.mcpTest?.(id)
      setChangingToken(false)
    } finally {
      setTestingId(null)
      load()
    }
  }
  const sync = async (id: number, query?: string): Promise<void> => {
    setSyncingId(id)
    setSyncMsg('')
    try {
      const res = await api.mcpIngest?.(id, query)
      if (res && !res.ok) setSyncMsg(res.error ?? 'Sync failed')
      else if (res && res.count === 0) setSyncMsg('Synced — nothing new found.')
      else if (res) setSyncMsg(`Synced ${res.count} item${res.count === 1 ? '' : 's'}.`)
    } finally {
      setSyncingId(null)
      load()
      const c = items.find((x) => x.id === id)
      if (c) setSyncedItems((await api.mcpItems?.(c.name)) ?? [])
    }
  }
  const openDetail = async (c: Connector): Promise<void> => {
    setDetailId(c.id)
    if (isPro) setSyncedItems((await api.mcpItems?.(c.name)) ?? [])
  }
  const fmtAgo = (ms: number | null): string => {
    if (!ms) return 'never'
    const s = Math.floor((Date.now() - ms) / 1000)
    if (s < 60) return 'just now'
    if (s < 3600) return `${Math.floor(s / 60)}m ago`
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`
    return `${Math.floor(s / 86400)}d ago`
  }

  return (
    <PageShell
      className="bg-neutral-950 font-mono"
      title={FEATURE_NAMES.connectors}
      description="Connect a tool. Actions it takes run only after you approve them."
      actions={
        <div className="flex items-center gap-3">
          {detailId == null && (
            <Segmented
              label="Filter connectors"
              size="sm"
              value={tab}
              onValueChange={setTab}
              options={(['all', 'connected', 'disconnected'] as const).map((t) => ({
                id: t,
                label: t === 'connected' && items.length > 0 ? `${t} ${items.length}` : t,
                icon: (
                  <span className="capitalize">
                    {t}
                    {t === 'connected' && items.length > 0 && (
                      <span className="ml-1 text-neutral-500">{items.length}</span>
                    )}
                  </span>
                )
              }))}
            />
          )}
          <IconTip label="Custom">
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Custom"
              aria-expanded={adding}
              onClick={() => setAdding((v) => !v)}
            >
              <IconPlus className="h-4 w-4" />
            </Button>
          </IconTip>
        </div>
      }
    >
      <div className="pb-2">
        {detailId == null && tab !== 'connected' && (
          <div className="mb-10">
            <QuickConnections hideConnected={tab === 'disconnected'} />
          </div>
        )}
        {(() => {
          const detail = detailId != null ? items.find((c) => c.id === detailId) : null
          if (detail) {
            const dcat = CONNECTOR_CATALOG.find((x) => x.name === detail.name)
            const tokenSecrets =
              dcat?.auth === 'token'
                ? dcat.secrets
                : dcat && detail.transport === 'stdio'
                  ? LEGACY_STDIO_SECRETS[dcat.id]
                  : undefined
            const dNotReady =
              dcat != null &&
              !dcat.ready &&
              !(detail.tools && detail.tools !== '[]' && detail.url?.startsWith('offgrid-')) // preview/unverified — don't expose Test/Sync
            const dtools = detail.tools
              ? (JSON.parse(detail.tools) as { name: string; description?: string }[])
              : []
            return (
              <div className="space-y-5">
                <IconTip label="All integrations">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="All integrations"
                    onClick={closeDetail}
                    className="text-neutral-400 hover:text-white"
                  >
                    <IconChevronLeft className="h-4 w-4" />
                  </Button>
                </IconTip>
                <div className="flex items-start gap-3">
                  {dcat ? (
                    <Badge id={dcat.id} color={dcat.color} letter={dcat.letter} />
                  ) : (
                    <div className="h-9 w-9 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h2 className="text-lg tracking-tight text-white">{detail.name}</h2>
                      {dNotReady ? (
                        <span className="rounded-sm bg-neutral-800 px-1 py-0.5 text-[11px] uppercase tracking-wide text-neutral-500">
                          disabled · preview
                        </span>
                      ) : detail.status === 'ok' ? (
                        <span className="text-xs text-green-500">connected</span>
                      ) : detail.status === 'error' ? (
                        <span className="text-xs text-red-400">error</span>
                      ) : (
                        <span className="text-xs text-neutral-600">not tested</span>
                      )}
                    </div>
                    {/* What it is, in words. The server address or command is an internal detail; it
                        stays in Edit for a custom server. */}
                    <div className="truncate text-xs text-neutral-500">
                      {dcat ? dcat.blurb : serverHost(detail)}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {!dNotReady && (
                      <>
                        <IconTip label="Test">
                          <Button
                            variant="outline"
                            size="icon-sm"
                            aria-label="Test"
                            aria-busy={testingId === detail.id || undefined}
                            onClick={() => test(detail.id)}
                            disabled={testingId === detail.id}
                            className="border-neutral-700 text-neutral-300 hover:border-green-500 hover:text-green-500 disabled:opacity-50"
                          >
                            <GlyphSwap glyphKey={testingId === detail.id ? 'busy' : 'idle'}>
                              {testingId === detail.id ? (
                                <IconLoader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <IconPlugConnected className="h-3.5 w-3.5" />
                              )}
                            </GlyphSwap>
                          </Button>
                        </IconTip>
                        <button
                          onClick={() => toggle(detail.id, !detail.enabled)}
                          className={`rounded-md px-3 py-1 text-xs ${detail.enabled ? 'text-green-500' : 'text-neutral-500'} hover:bg-neutral-800`}
                        >
                          {detail.enabled ? 'On' : 'Off'}
                        </button>
                      </>
                    )}
                    <IconTip label="Edit">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Edit"
                        onClick={() => startEdit(detail)}
                        className="text-neutral-300"
                      >
                        <IconPencil className="h-4 w-4" />
                      </Button>
                    </IconTip>
                    <IconTip label={`Remove ${detail.name}`}>
                      <button
                        aria-label={`Remove ${detail.name}`}
                        onClick={() => {
                          setEditing(false)
                          setConfirmRemove(true)
                        }}
                        className="rounded-md p-1 text-neutral-600 hover:text-red-400"
                      >
                        <IconTrash className="h-4 w-4" />
                      </button>
                    </IconTip>
                  </div>
                </div>
                {confirmRemove && (
                  <div
                    role="alertdialog"
                    aria-label={`Remove ${detail.name}?`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-neutral-800 p-3"
                  >
                    <p className="text-xs leading-4 text-neutral-400">
                      Remove {detail.name}? Off Grid AI forgets its settings and sign-in. Items
                      already saved to memory stay.
                    </p>
                    <div className="flex gap-1">
                      <button
                        onClick={() => setConfirmRemove(false)}
                        className="rounded-md px-3 py-1 text-xs text-neutral-300 hover:bg-neutral-800"
                      >
                        Keep
                      </button>
                      <button
                        onClick={async () => {
                          setConfirmRemove(false)
                          await remove(detail.id)
                          setDetailId(null)
                        }}
                        className="rounded-md bg-red-500/90 px-3 py-1 text-xs text-neutral-950 hover:bg-red-400"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                )}
                {/* Its name can stay while its address changes: these words are only about the real one. */}
                {dcat?.about && detail.url === dcat.url && !editing && (
                  <ConnectorAbout about={dcat.about} docsUrl={dcat.docsUrl} />
                )}
                {editing && (
                  <form
                    aria-label={`Edit ${detail.name}`}
                    className="space-y-3 rounded-md border border-neutral-800 bg-neutral-900/40 p-3"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void saveEdit(detail)
                    }}
                  >
                    <label className="block space-y-1 text-xs text-neutral-500">
                      Name
                      <input
                        value={edit.name}
                        onChange={(e) => setEdit((p) => ({ ...p, name: e.target.value }))}
                        className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-600"
                      />
                    </label>
                    {detail.transport === 'http' ? (
                      <label className="block space-y-1 text-xs text-neutral-500">
                        Server address
                        <input
                          value={edit.url}
                          onChange={(e) => setEdit((p) => ({ ...p, url: e.target.value }))}
                          className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-600"
                        />
                      </label>
                    ) : (
                      <>
                        <label className="block space-y-1 text-xs text-neutral-500">
                          Command
                          <input
                            value={edit.command}
                            onChange={(e) => setEdit((p) => ({ ...p, command: e.target.value }))}
                            className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-600"
                          />
                        </label>
                        <ArgsTagsField
                          label="Arguments"
                          value={edit.args}
                          onChange={(args) => setEdit((p) => ({ ...p, args }))}
                        />
                        {dcat ? null : (
                          <ConnectorEnvFields
                            value={editEnvKeys}
                            onChange={setEditEnvKeys}
                            savedKeys={
                              detail.env_keys ? (JSON.parse(detail.env_keys) as string[]) : []
                            }
                          />
                        )}
                      </>
                    )}
                    {detail.transport === 'http' && (!dcat || detail.apiKeyHeader) ? (
                      <ConnectorApiKeyFields
                        value={editSignIn}
                        onChange={setEditSignIn}
                        saved={Boolean(detail.apiKeyHeader)}
                      />
                    ) : null}
                    <p className="text-xs leading-4 text-neutral-500">
                      A new address or command signs out of the old server. Test the connection
                      after saving.
                    </p>
                    {editError && <p className="text-xs text-red-400/80">{editError}</p>}
                    <div className="flex items-center gap-2">
                      <button
                        type="submit"
                        className="rounded-md bg-green-500 px-3 py-2 text-xs text-neutral-950 hover:bg-green-400"
                      >
                        Save
                      </button>
                      <IconTip label="Cancel">
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-sm"
                          aria-label="Cancel"
                          onClick={() => setEditing(false)}
                          className="border-neutral-700 text-neutral-300"
                        >
                          <IconX className="h-3.5 w-3.5" />
                        </Button>
                      </IconTip>
                    </div>
                  </form>
                )}
                {(editing || changingToken) && tokenSecrets?.length ? (
                  <div className="space-y-2">
                    {changingToken ? (
                      <ConnectorSecretsForm
                        secrets={tokenSecrets}
                        connecting={testingId === detail.id}
                        onConnect={(values) => void changeToken(detail.id, values)}
                        onCancel={() => setChangingToken(false)}
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setChangingToken(true)}
                        className="text-xs text-green-500 hover:underline"
                      >
                        Change token
                      </button>
                    )}
                  </div>
                ) : null}
                {dNotReady && (
                  <p className="text-xs text-neutral-500">
                    This integration isn&apos;t verified yet — connect/test/sync are disabled. You
                    can remove this entry.
                  </p>
                )}
                {!dNotReady && detail.status === 'error' && detail.status_detail && (
                  // The shared failure rule says what went wrong and the one step: a refused token
                  // opens the token form here, a signed-out account signs in again with Test.
                  <FailureNotice
                    error={detail.status_detail}
                    context={{
                      auth: dcat?.auth === 'token' || detail.apiKeyHeader ? 'token' : 'oauth'
                    }}
                    onRetry={() => {
                      if (dcat?.auth === 'token' && dcat.secrets?.length) setChangingToken(true)
                      else if (detail.apiKeyHeader) startEdit(detail)
                      else void test(detail.id)
                    }}
                  />
                )}

                {!dNotReady && detail.status === 'ok' && detail.liveOnly && (
                  <p className="text-xs leading-relaxed text-neutral-500">
                    Read live when you ask. Nothing from this account is saved to memory.
                  </p>
                )}
                {isPro && !dNotReady && detail.status === 'ok' && !detail.liveOnly && (
                  <div className="flex items-center gap-2">
                    <IconTip label="Sync recent">
                      <Button
                        size="icon-sm"
                        aria-label="Sync recent"
                        aria-busy={syncingId === detail.id || undefined}
                        onClick={() => sync(detail.id)}
                        disabled={syncingId === detail.id}
                        className="shrink-0 bg-green-500/90 text-neutral-950 hover:bg-green-400 disabled:opacity-50"
                      >
                        <IconRefresh
                          className={`h-3.5 w-3.5 ${syncingId === detail.id ? 'animate-spin' : ''}`}
                        />
                      </Button>
                    </IconTip>
                    <ConnectorPullQueryField
                      key={detail.id}
                      connectorName={detail.name}
                      disabled={syncingId === detail.id}
                      onPull={(query) => void sync(detail.id, query)}
                    />
                  </div>
                )}
                {syncMsg && <p className="text-xs leading-relaxed text-neutral-400">{syncMsg}</p>}

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                  {/* Synced data — the meat (wide) */}
                  {isPro && !detail.liveOnly && (
                    <section className="lg:col-span-2">
                      <h3 className="mb-2 text-[11px] uppercase tracking-wide text-neutral-500">
                        Synced data · {(detail.synced_count ?? 0).toLocaleString()} items
                      </h3>
                      {syncedItems.length === 0 ? (
                        <p className="text-xs text-neutral-600">
                          Nothing yet. Sync, or pull something specific.
                        </p>
                      ) : (
                        <div className="space-y-1">
                          {syncedItems.map((it) => (
                            <div key={it.id} className="flex items-start gap-2 text-xs">
                              <span className="shrink-0 text-neutral-600">
                                {it.ts.slice(5, 16)}
                              </span>
                              {it.url ? (
                                <a
                                  href={it.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-green-500 hover:underline"
                                >
                                  {it.summary} ↗
                                </a>
                              ) : (
                                <span className="text-neutral-300">{it.summary}</span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {/* Tools (narrow side column) */}
                  {dtools.length > 0 && (
                    <section className="lg:col-span-1">
                      <h3 className="mb-1 text-[11px] uppercase tracking-wide text-neutral-500">
                        Tools · {dtools.length}
                      </h3>
                      <div className="flex flex-wrap gap-1">
                        {dtools.map((t) => (
                          <span
                            key={t.name}
                            title={t.description}
                            className="rounded-sm bg-neutral-800 px-2 py-0.5 text-xs text-neutral-400"
                          >
                            {toolLabel(t.name)}
                          </span>
                        ))}
                      </div>
                    </section>
                  )}
                </div>
              </div>
            )
          }
          return (
            <div className="space-y-6">
              {/* Custom (advanced) form */}
              {adding && (
                <div className="space-y-3 rounded-md border border-neutral-800 bg-neutral-900/40 p-3">
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Name"
                    className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-600"
                  />
                  <Segmented
                    label="Transport"
                    size="sm"
                    className="w-fit"
                    value={transport}
                    onValueChange={setTransport}
                    options={[
                      { id: 'http', label: 'HTTP / SSE' },
                      { id: 'stdio', label: 'stdio (local)' }
                    ]}
                  />
                  {transport === 'http' ? (
                    <>
                      <input
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                        placeholder="https://mcp.example.com/endpoint"
                        className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-600"
                      />
                      <ConnectorApiKeyFields value={signIn} onChange={setSignIn} />
                    </>
                  ) : (
                    <>
                      <input
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                        placeholder="command (e.g. npx)"
                        className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-600"
                      />
                      <ArgsTagsField value={args} onChange={setArgs} placeholder="args" />
                      <ConnectorEnvFields value={envKeys} onChange={setEnvKeys} />
                    </>
                  )}
                  {addError && (
                    <p role="alert" className="text-xs text-red-400/80">
                      {addError}
                    </p>
                  )}
                  <div className="flex items-center gap-2">
                    <button
                      onClick={addCustom}
                      disabled={savingCustom}
                      aria-busy={savingCustom || undefined}
                      className="rounded-md bg-green-500 px-3 py-2 text-xs text-neutral-950 hover:bg-green-400 disabled:opacity-60"
                    >
                      {savingCustom ? 'Adding…' : 'Add'}
                    </button>
                    <IconTip label="Cancel">
                      <Button
                        variant="outline"
                        size="icon-sm"
                        aria-label="Cancel"
                        onClick={() => setAdding(false)}
                        className="border-neutral-700 text-neutral-300"
                      >
                        <IconX className="h-3.5 w-3.5" />
                      </Button>
                    </IconTip>
                  </div>
                </div>
              )}

              {/* CATALOG GALLERY — grouped by category (Disconnected) */}
              {tab !== 'connected' &&
                CATEGORY_ORDER.map((cat) => {
                  const entries = gallery.filter((e) => e.category === cat)
                  if (entries.length === 0) return null
                  return (
                    <section key={cat}>
                      <h2 className="mb-3 text-[11px] uppercase tracking-widest text-neutral-500">
                        {cat}
                      </h2>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                        {entries.map((e) => {
                          const canConnect = e.ready && tokenFor?.id !== e.id
                          // The sign-in wait and an error need the card's width; beside the name
                          // they ran over it.
                          const controlsBelow = connecting.has(e.id) || Boolean(errorFor[e.id])
                          const summary = (
                            <>
                              <Badge id={e.id} color={e.color} letter={e.letter} />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1">
                                  <span className="text-sm text-neutral-100">{e.name}</span>
                                  {!e.ready && (
                                    <span className="rounded-sm bg-neutral-800 px-1 py-0.5 text-[11px] uppercase tracking-wide text-neutral-500">
                                      disabled
                                    </span>
                                  )}
                                </div>
                                <p className="truncate text-xs text-neutral-500">{e.blurb}</p>
                              </div>
                            </>
                          )
                          return (
                            <div
                              key={e.id}
                              className={`flex flex-col gap-2 rounded-md border border-neutral-800 bg-neutral-900/40 p-3 ${!e.ready ? 'opacity-55' : ''}`}
                            >
                              <div className="flex items-center gap-3">
                                {e.about ? (
                                  <button
                                    type="button"
                                    aria-label={`About ${e.name}`}
                                    title={`What ${e.name} does`}
                                    onClick={() => setAboutFor(e)}
                                    className="-m-1 flex min-w-0 flex-1 items-center gap-3 rounded-md p-1 text-left transition-colors hover:bg-neutral-800/60"
                                  >
                                    {summary}
                                  </button>
                                ) : (
                                  summary
                                )}
                                {/* Connect sits on the row, as it does for the tools above; only a
                                  token form opens below it. */}
                                {canConnect && !controlsBelow ? connectControls(e) : null}
                              </div>
                              {canConnect && controlsBelow ? connectControls(e) : null}
                              {e.ready && (
                                <ConnectorSetup
                                  entry={e}
                                  onReadyChange={(r) =>
                                    setByoReady((p) => (p[e.id] === r ? p : { ...p, [e.id]: r }))
                                  }
                                />
                              )}
                              {/* The "disabled" badge beside the name is the one indicator here. */}
                              {e.ready && tokenFor?.id === e.id ? (
                                <div className="space-y-2">
                                  {e.ownAppSteps ? (
                                    <ConnectorOwnAppSteps
                                      service={e.name}
                                      steps={e.ownAppSteps}
                                      docsUrl={e.docsUrl}
                                    />
                                  ) : (
                                    (setupHintFor(e.id) || e.docsUrl) && (
                                      <p className="text-xs leading-relaxed text-neutral-500">
                                        {setupHintFor(e.id)}{' '}
                                        {e.docsUrl && (
                                          <a
                                            href={e.docsUrl}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="text-green-500 hover:underline"
                                          >
                                            How to get this →
                                          </a>
                                        )}
                                      </p>
                                    )
                                  )}
                                  {errorFor[e.id] && (
                                    <p className="text-xs leading-relaxed text-red-400/80">
                                      {errorFor[e.id]}
                                    </p>
                                  )}
                                  <ConnectorSecretsForm
                                    secrets={e.secrets ?? []}
                                    onConnect={(secrets) => void doConnect(e, secrets)}
                                    onCancel={() => setTokenFor(null)}
                                    connecting={connecting.has(e.id)}
                                  />
                                </div>
                              ) : null}
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  )
                })}

              {/* INSTALLED (Connected) */}
              {tab !== 'disconnected' && (
                <section>
                  <div className="mb-3 flex min-h-7 items-center gap-2">
                    <h2 className="flex-1 text-[11px] uppercase tracking-widest text-neutral-500">
                      Connected
                    </h2>
                    {(switchable.length > 1 || selecting) &&
                      (selecting ? (
                        <>
                          <span className="text-xs text-neutral-500">{pickedCount} selected</span>
                          <button
                            type="button"
                            onClick={() =>
                              setPicked(
                                pickedCount === switchable.length
                                  ? new Set()
                                  : new Set(switchable.map((c) => c.id))
                              )
                            }
                            className="rounded-md px-2 py-1 text-xs text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
                          >
                            {pickedCount === switchable.length ? 'Select none' : 'Select all'}
                          </button>
                          <button
                            type="button"
                            disabled={pickedCount === 0 || bulkBusy}
                            onClick={() => void setPickedEnabled(false)}
                            className="rounded-md border border-neutral-700 px-2 py-1 text-xs text-neutral-300 hover:border-neutral-500 disabled:opacity-40"
                          >
                            Turn off
                          </button>
                          <button
                            type="button"
                            disabled={pickedCount === 0 || bulkBusy}
                            onClick={() => void setPickedEnabled(true)}
                            className="rounded-md bg-green-500 px-2 py-1 text-xs text-neutral-950 hover:bg-green-400 disabled:opacity-40"
                          >
                            Turn on
                          </button>
                          <button
                            type="button"
                            onClick={endSelecting}
                            className="rounded-md px-2 py-1 text-xs text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
                          >
                            Done
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setSelecting(true)}
                          className="rounded-md px-2 py-1 text-xs text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
                        >
                          Select
                        </button>
                      ))}
                  </div>
                  {loading && items.length === 0 ? (
                    <div className="space-y-2" aria-busy="true" aria-label="Loading connections">
                      {[0, 1, 2].map((i) => (
                        <Skeleton key={i} className="h-[52px] w-full rounded-md" />
                      ))}
                    </div>
                  ) : items.length === 0 ? (
                    <p className="py-5 text-xs text-neutral-600">
                      Nothing connected yet. Pick one above.
                    </p>
                  ) : (
                    <div className="divide-y divide-neutral-800 overflow-hidden rounded-md border border-neutral-800 bg-neutral-900/40">
                      <AnimatePresence initial={false}>
                        {items.map((c) => {
                          const cat = CONNECTOR_CATALOG.find((x) => x.name === c.name)
                          const notReady = isPreviewOnly(c)
                          return (
                            <motion.div
                              key={c.id}
                              layout
                              initial={{ opacity: 0, y: 6 }}
                              animate={{ opacity: 1, y: 0 }}
                              exit={{ opacity: 0 }}
                              transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
                              className={`flex w-full items-center gap-3 pr-3 transition-colors hover:bg-neutral-800/40 ${notReady ? 'opacity-55' : ''}`}
                            >
                              {selecting && notReady && <span className="w-7 pl-3" />}
                              {selecting && !notReady && (
                                <span className="pl-3">
                                  <Checkbox
                                    aria-label={`Select ${c.name}`}
                                    checked={picked.has(c.id)}
                                    onCheckedChange={(next) => pick(c.id, next === true)}
                                  />
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  selecting && !notReady
                                    ? pick(c.id, !picked.has(c.id))
                                    : openDetail(c)
                                }
                                className="flex min-w-0 flex-1 items-center gap-3 py-2 pl-3 text-left"
                              >
                                {cat ? (
                                  <Badge id={cat.id} color={cat.color} letter={cat.letter} />
                                ) : (
                                  <div className="h-9 w-9 shrink-0" />
                                )}
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2">
                                    <span className="text-sm text-neutral-100">{c.name}</span>
                                    {notReady ? (
                                      <span className="rounded-sm bg-neutral-800 px-1 py-0.5 text-[11px] uppercase tracking-wide text-neutral-500">
                                        disabled · preview
                                      </span>
                                    ) : c.status === 'ok' ? (
                                      <span className="flex items-center gap-1 text-xs text-green-500">
                                        <IconCircleCheck className="h-3.5 w-3.5" /> connected
                                      </span>
                                    ) : c.status === 'error' ? (
                                      <span className="flex items-center gap-1 text-xs text-red-400">
                                        <IconAlertTriangle className="h-3.5 w-3.5" /> error
                                      </span>
                                    ) : (
                                      <span className="text-xs text-neutral-600">not tested</span>
                                    )}
                                  </div>
                                  <div className="text-xs text-neutral-500">
                                    {notReady
                                      ? 'Integration not verified yet'
                                      : c.liveOnly
                                        ? 'Read live when you ask'
                                        : `${c.synced_count ?? 0} items synced · last ${fmtAgo(c.last_synced)}`}
                                  </div>
                                </div>
                              </button>
                              {!notReady && (
                                <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs">
                                  <span
                                    className={c.enabled ? 'text-green-500' : 'text-neutral-500'}
                                  >
                                    {c.enabled ? 'On' : 'Off'}
                                  </span>
                                  <Switch
                                    aria-label={`${c.name} on`}
                                    checked={!!c.enabled}
                                    onCheckedChange={(next) => void toggle(c.id, next)}
                                  />
                                </label>
                              )}
                              <IconChevronRight className="h-4 w-4 shrink-0 text-neutral-600" />
                            </motion.div>
                          )
                        })}
                      </AnimatePresence>
                    </div>
                  )}
                </section>
              )}
            </div>
          )
        })()}
      </div>
      <AnimatePresence>
        {aboutFor?.about && (
          <ConnectorAboutPanel
            key={aboutFor.id}
            entry={aboutFor}
            about={aboutFor.about}
            icon={<Badge id={aboutFor.id} color={aboutFor.color} letter={aboutFor.letter} />}
            onClose={() => setAboutFor(null)}
          >
            {!connecting.has(aboutFor.id) &&
            items.some(
              // The address, not the name: anyone can call another server by this name.
              (c) => c.status === 'ok' && c.url === aboutFor.url
            ) ? (
              <span className="flex h-7 items-center gap-1 text-xs text-green-500">
                <IconCircleCheck className="h-3.5 w-3.5" /> Connected
              </span>
            ) : (
              connectControls(aboutFor, true)
            )}
          </ConnectorAboutPanel>
        )}
      </AnimatePresence>
    </PageShell>
  )
}
