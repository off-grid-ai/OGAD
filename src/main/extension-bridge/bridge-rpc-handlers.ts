import { chatHandlers } from './bridge-chat-handlers'
import { bridgeMediaData, mediaHandlers } from './bridge-media-handlers'
import { parseConversationParams, type ConversationSearchParams } from './bridge-conversations'
import { isSettingsSection, parseSettingsPatch } from './bridge-settings'
import { announceSettingsChangedElsewhere } from '../task-settings-events'
import type { BridgeFeatures, RpcMethod } from './bridge-protocol'
import type { BridgeDeps, PairedBrowser } from './bridge-types'
import { nextSettingsVersion, settingsChanged } from '../settings-version'
import { forgetBrowserMeeting, parseMeetingPlatform, recordBrowserMeeting } from './browser-meeting'

/** How long one watch request waits before answering unchanged. */
const SETTINGS_WATCH_MS = 25_000

const isTaskId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
type Handler = (params: Record<string, unknown>, browser: PairedBrowser) => Promise<unknown>

/** End a browser's pairing: its runs stop, its key is forgotten and its live socket closes.
 *  The browser asks for this itself (unpair), or the person removes it on Desktop. */
export async function unpairBrowser(
  deps: BridgeDeps,
  browser: PairedBrowser,
  forgetSession: (id: string) => void
): Promise<void> {
  await deps.data.chat?.({ action: 'disconnect' }, browser).catch(() => undefined)
  const all = await deps.store.list()
  await deps.store.save(all.filter((b) => b.id !== browser.id))
  forgetSession(browser.id)
  forgetBrowserMeeting(browser.id)
}

export function rpcHandlers(
  deps: BridgeDeps,
  forgetSession: (id: string) => void
): Record<RpcMethod, Handler> {
  const requireFeature = (feature: keyof BridgeFeatures): void => {
    const features = deps.data.features()
    if (features[feature]) return
    const proOnly = feature === 'vault' || feature === 'tools' || feature === 'writing'
    throw new Error(proOnly && !features.pro ? 'pro_required' : `${feature}_unavailable`)
  }

  return {
    ...chatHandlers(deps.data.chat),
    ...mediaHandlers({ ...bridgeMediaData, ...deps.data }),
    state: async (_p, browser) => ({
      desktopName: deps.data.desktopName(),
      deviceName: browser.name,
      features: deps.data.features()
    }),
    'conversations.list': async (p) => {
      const params = parseConversationParams(p, false)
      if (!Object.keys(p).length) return deps.data.listConversations()
      if (!deps.data.listConversationPage) throw new Error('chats_unavailable')
      return deps.data.listConversationPage(params)
    },
    'conversations.search': async (p) => {
      const params = parseConversationParams(p, true) as ConversationSearchParams
      if (!deps.data.searchConversations) throw new Error('chats_unavailable')
      return deps.data.searchConversations(params)
    },
    'conversations.put': async (p, browser) => {
      await deps.data.putConversation(p.conversation, browser)
      return true
    },
    'conversations.selectVersion': async (p) => {
      if (
        typeof p.id !== 'string' ||
        !p.id ||
        typeof p.messageId !== 'string' ||
        !p.messageId ||
        (p.direction !== 1 && p.direction !== -1)
      ) {
        throw new Error('invalid')
      }
      if (!deps.data.selectConversationVersion) throw new Error('chats_unavailable')
      return deps.data.selectConversationVersion(p.id, p.messageId, p.direction)
    },
    'conversations.delete': async (p) => {
      if (typeof p.id !== 'string' || !p.id) {
        throw new Error('invalid')
      }
      await deps.data.deleteConversation(p.id)
      return true
    },
    'tools.list': async (p) => {
      if (p.task !== undefined && (typeof p.task !== 'string' || p.task.length > 32_000)) {
        throw new Error('invalid')
      }
      return deps.data.listTools(typeof p.task === 'string' ? p.task : undefined)
    },
    'tools.run': async (p, browser) => {
      if (typeof p.name !== 'string' || typeof p.args !== 'object' || p.args === null) {
        throw new Error('invalid')
      }
      const tabId = p.tabId
      if (tabId !== undefined && !(Number.isSafeInteger(tabId) && Number(tabId) >= 0)) {
        throw new Error('invalid')
      }
      // Direct tool calls from a paired browser run only the read-only tools Desktop lists.
      // Acting tools run only inside a Desktop-owned chat run. Tools turned off since listing never run.
      const name = p.name
      const listed = (await deps.data.listTools()).some(
        (tool) => (tool as { name?: unknown }).name === name
      )
      if (!listed) {
        requireFeature('tools')
        throw new Error('tool_unavailable')
      }
      return deps.data.runTool(
        p.name,
        p.args as Record<string, unknown>,
        browser,
        tabId === undefined ? undefined : Number(tabId)
      )
    },
    'tasks.latest': async (p, browser) => {
      requireFeature('tools')
      if (typeof p.since !== 'number' || !Number.isFinite(p.since)) {
        throw new Error('invalid')
      }
      if (p.taskId !== undefined && !isTaskId(p.taskId)) {
        throw new Error('invalid')
      }
      return deps.data.latestTask(browser, p.since, p.taskId)
    },
    'tasks.stop': async (p, browser) => {
      // A browser can still stop its own task after Pro access ends.
      if (!isTaskId(p.taskId)) {
        throw new Error('invalid')
      }
      return deps.data.stopTask(browser, p.taskId)
    },
    'meeting.presence': async (p, browser) => {
      const platform = parseMeetingPlatform(p.platform)
      if (platform === undefined) {
        throw new Error('invalid')
      }
      // A pairing may have replaced this browser while its request was being opened.
      if (!(await deps.store.list()).some((b) => b.id === browser.id)) {
        throw new Error('unpaired')
      }
      recordBrowserMeeting(browser.id, platform, deps.now())
      return true
    },
    'models.setTaskRole': async (p) => {
      const result = await deps.data.setTaskRole({ task: p.task, role: p.role, modelId: p.modelId })
      if (!result.success) throw new Error(result.error ?? 'invalid')
      return result
    },
    vault: async (p, browser) => {
      requireFeature('vault')
      const kinds = Array.isArray(p.kinds)
        ? p.kinds.filter((kind): kind is string => typeof kind === 'string').slice(0, 16)
        : undefined
      return deps.data.vault(p.request, browser, kinds)
    },
    writing: async (p, browser) => {
      requireFeature('writing')
      if (!deps.data.writing) throw new Error('writing_unavailable')
      return deps.data.writing(p.request, browser)
    },
    'settings.get': async (p) => {
      if (!isSettingsSection(p.section)) {
        throw new Error('invalid')
      }
      return deps.data.readSettings(p.section)
    },
    'settings.set': async (p) => {
      const patch = isSettingsSection(p.section) ? parseSettingsPatch(p.section, p.patch) : null
      if (!patch || !isSettingsSection(p.section)) {
        throw new Error('invalid')
      }
      await deps.data.writeSettings(p.section, patch)
      settingsChanged()
      announceSettingsChangedElsewhere(p.section)
      return deps.data.readSettings(p.section)
    },
    // Held open until something a Settings screen shows changes, so an open panel re-reads on
    // change instead of on a timer. A timeout answers with the same version and is asked again.
    'settings.watch': async (p) => {
      const since = typeof p.since === 'number' ? p.since : undefined
      return { version: await nextSettingsVersion(since, SETTINGS_WATCH_MS) }
    },
    unpair: async (_p, browser) => {
      await unpairBrowser(deps, browser, forgetSession)
      return true
    }
  }
}
