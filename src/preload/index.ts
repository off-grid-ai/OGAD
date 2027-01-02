import type { RuntimeBackend } from '../shared/runtime-backends'
import type { FasterAnswersStatus, TimedAnswer } from '../shared/faster-answers'
import { UI_MOTION_CHANNEL, type MotionPreference } from '../shared/ui-motion'
import {
  ZOOM_CHANGED_CHANNEL,
  ZOOM_GET_CHANNEL,
  ZOOM_STEP_CHANNEL,
  type ZoomStep
} from '../shared/window-zoom'
import type { PerformancePackStatus } from '../shared/performance-pack'
import type { EngineUpdateStatus, MlxEngineStatus } from '../shared/engine-updates'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  CACHE_CLEANUP_CHANNEL,
  type ArtifactKindContract,
  type ActiveChatStreamContract,
  type CacheCleanupResultContract,
  type RagChatResultContract,
  type SystemHealthComponentContract,
  type GatewayApiKeySettingsContract,
  type KeepLoadedStateContract,
  type SystemHealthContract
} from '../shared/ipc-contracts'
import type {
  ImageGenerationRequestContract,
  ImageGenerationResultContract
} from '../shared/image-generation-contract'
import {
  BACKUP_EXPORT_ALL_CHANNEL,
  BACKUP_IMPORT_CHANNEL,
  type BackupDeliveryContract,
  type BackupRestoreSummaryContract
} from '../shared/backup-contracts'
import type {
  BrowserControl,
  BrowserNavigationState,
  BrowserSessionsSnapshot,
  BrowserTaskPointer,
  ManualBrowserHistoryEntry
} from '../shared/browser-session'
import type {
  BrowserBookmark,
  BrowserChromeCommand,
  BrowserDownload,
  BrowserFillOutcome,
  BrowserImportRequest,
  BrowserImportResult,
  BrowserImportSite,
  BrowserImportSource,
  BrowserFindResult,
  BrowserVaultState,
  BrowserVisit
} from '../shared/browser-library'
import type { TaskGuideInput } from '../shared/task-guidance'
import type { RemoteVisionServerUpdate } from '../shared/remote-vision-server'
import type { StartupSnapshot } from '../shared/startup-contract'
import type { ProjectDeleteOutcome } from '../shared/project-delete-outcome'
import {
  PROJECT_DOCUMENT_TRANSFER_DISMISS,
  PROJECT_DOCUMENT_TRANSFER_EVENT,
  PROJECT_DOCUMENT_TRANSFERS_SNAPSHOT,
  type ProjectDocumentTransfer
} from '../shared/project-document-transfer'
import type { TaskRunSnapshot } from '../main/tasks/task-history-store'
import {
  ANALYTICS_CHANNELS,
  ANALYTICS_CONSENT_OFF,
  type AnalyticsConsent,
  type AnalyticsPromptKind,
  type FlowReport,
  type ModelPickSource,
  type OptInSource,
  type RendererAnalyticsEvent,
  type RendererAnalyticsEvents,
  type RendererErrorReport
} from '../shared/analytics'

console.log('PRELOAD SCRIPT LOADED')

type IpcListener = Parameters<typeof ipcRenderer.removeListener>[1]

let liveProEntitled = ipcRenderer.sendSync('pro:is-enabled') === true

/** Consent before the first paint, so no screen view is reported for a user who did not opt in. */
function initialAnalyticsConsent(): AnalyticsConsent {
  const value: unknown = ipcRenderer.sendSync(ANALYTICS_CHANNELS.consentSync)
  return value && typeof value === 'object'
    ? { ...ANALYTICS_CONSENT_OFF, ...(value as Partial<AnalyticsConsent>) }
    : ANALYTICS_CONSENT_OFF
}

function unsubscribe(channel: string, listener: IpcListener): () => void {
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const offGridApi = {
  // Open-core: is the pro tier active in this build/session? The main process
  // owns the decision (pro code bundled AND a valid Keygen license / env override)
  // and we read it synchronously at preload time so the renderer can lock/unlock
  // pro tabs without an async round-trip. See main/license-ipc.ts (`pro:is-enabled`).
  // Falls back to false if the handler isn't registered (should never happen).
  isPro: liveProEntitled,
  proEntitlementBootstrapEnabled:
    ipcRenderer.sendSync('pro:entitlement-bootstrap-enabled') === true,
  // Host OS, bridged once so renderer copy and availability rules use the same value.
  platform: process.platform,
  // Settings > UI > Animations: main gives every app window this prefers-reduced-motion.
  setMotionPreference: (preference: MotionPreference): void =>
    ipcRenderer.send(UI_MOTION_CHANNEL, preference),
  // Settings > UI > Size: the one saved zoom level every app window shows.
  zoom: {
    get: (): Promise<number> => ipcRenderer.invoke(ZOOM_GET_CHANNEL),
    step: (step: ZoomStep): Promise<number> => ipcRenderer.invoke(ZOOM_STEP_CHANNEL, step),
    onChange: (listener: (level: number) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, level: number): void => listener(level)
      ipcRenderer.on(ZOOM_CHANGED_CHANNEL, handler)
      return () => ipcRenderer.removeListener(ZOOM_CHANGED_CHANNEL, handler)
    }
  },
  // Opt-in analytics. Main validates every report and sends nothing without consent.
  analytics: {
    consent: initialAnalyticsConsent(),
    setConsent: (patch: { usage?: boolean; crashes?: boolean }): Promise<AnalyticsConsent> =>
      ipcRenderer.invoke(ANALYTICS_CHANNELS.setConsent, patch),
    optIn: (source: OptInSource): Promise<AnalyticsConsent> =>
      ipcRenderer.invoke(ANALYTICS_CHANNELS.optIn, source),
    dismissPrompt: (): Promise<AnalyticsConsent> =>
      ipcRenderer.invoke(ANALYTICS_CHANNELS.dismissPrompt),
    capture: <E extends RendererAnalyticsEvent>(
      event: E,
      properties?: RendererAnalyticsEvents[E]
    ): void => ipcRenderer.send(ANALYTICS_CHANNELS.capture, event, properties ?? {}),
    flow: (report: FlowReport): void => ipcRenderer.send(ANALYTICS_CHANNELS.flow, report),
    reportError: (report: RendererErrorReport): void =>
      ipcRenderer.send(ANALYTICS_CHANNELS.rendererError, report),
    readLog: (): Promise<{ path: string; text: string; truncated: boolean }> =>
      ipcRenderer.invoke(ANALYTICS_CHANNELS.readLog),
    emailLog: (): Promise<boolean> => ipcRenderer.invoke(ANALYTICS_CHANNELS.emailLog),
    revealLog: (): Promise<boolean> => ipcRenderer.invoke(ANALYTICS_CHANNELS.revealLog),
    onConsentChanged: (cb: (consent: AnalyticsConsent) => void) => {
      const sub = (_e: unknown, consent: AnalyticsConsent): void => cb(consent)
      ipcRenderer.on(ANALYTICS_CHANNELS.consentChanged, sub)
      return unsubscribe(ANALYTICS_CHANNELS.consentChanged, sub)
    },
    onPrompt: (cb: (kind: AnalyticsPromptKind) => void) => {
      const sub = (_e: unknown, kind: AnalyticsPromptKind): void => cb(kind)
      ipcRenderer.on(ANALYTICS_CHANNELS.prompt, sub)
      return unsubscribe(ANALYTICS_CHANNELS.prompt, sub)
    }
  },
  // License (Keygen) activation + status for the upgrade/settings UI.
  license: {
    status: () => ipcRenderer.invoke('license:status'),
    activate: (key: string) => ipcRenderer.invoke('license:activate', key),
    listDevices: () => ipcRenderer.invoke('license:list-devices'),
    deactivate: (machineId: string) => ipcRenderer.invoke('license:deactivate', machineId),
    resetCurrentDevice: () => ipcRenderer.invoke('license:reset-current-device'),
    clear: () => ipcRenderer.invoke('license:clear'),
    payUrl: () => ipcRenderer.invoke('license:pay-url'),
    openPay: () => ipcRenderer.invoke('license:open-pay'),
    relaunch: () => ipcRenderer.invoke('license:relaunch'),
    onChanged: (cb: (info: unknown) => void) => {
      const sub = (_e: unknown, info: unknown): void => cb(info)
      ipcRenderer.on('license:changed', sub)
      return unsubscribe('license:changed', sub)
    }
  },
  // Files and terminal: folders, permission mode, inline approval answers, Stop and Undo.
  workspace: {
    getSettings: () => ipcRenderer.invoke('workspace:get-settings'),
    // Only the settings that changed; main merges them onto what is saved.
    setSettings: (patch: unknown) => ipcRenderer.invoke('workspace:set-settings', patch),
    editList: (key: string, op: 'add' | 'remove', value: unknown) =>
      ipcRenderer.invoke('workspace:edit-list', key, op, value),
    setAllowAll: (conversationId: string, on: boolean) =>
      ipcRenderer.invoke('workspace:set-allow-all', conversationId, on),
    sandboxStatus: () => ipcRenderer.invoke('workspace:sandbox-status'),
    addFolder: (conversationId?: string) =>
      ipcRenderer.invoke('workspace:add-folder', conversationId),
    grantFolder: (folder: string, conversationId?: string) =>
      ipcRenderer.invoke('workspace:grant-folder', folder, conversationId),
    revokeFolder: (folder: string, conversationId?: string) =>
      ipcRenderer.invoke('workspace:revoke-folder', folder, conversationId),
    answer: (id: string, answer: unknown) => ipcRenderer.invoke('workspace:answer', id, answer),
    stopRun: (runId: string) => ipcRenderer.invoke('workspace:stop-run', runId),
    undo: (changeId: string) => ipcRenderer.invoke('workspace:undo', changeId),
    onSettingsChanged: (cb: (settings: unknown) => void) => {
      const sub = (_e: unknown, settings: unknown): void => cb(settings)
      ipcRenderer.on('workspace:settings-changed', sub)
      return unsubscribe('workspace:settings-changed', sub)
    }
  },
  // Approval UX v2: the inline gate card + outcome/undo feed (core surface).
  actions: {
    resolveGate: (actionId: string, decision: unknown) =>
      ipcRenderer.invoke('actions:resolve-gate', actionId, decision),
    undo: (record: unknown) => ipcRenderer.invoke('actions:undo', record),
    onGatePending: (cb: (request: unknown) => void) => {
      const sub = (_e: unknown, request: unknown): void => cb(request)
      ipcRenderer.on('actions:gate-pending', sub)
      return unsubscribe('actions:gate-pending', sub)
    },
    onOutcome: (cb: (outcome: unknown) => void) => {
      const sub = (_e: unknown, outcome: unknown): void => cb(outcome)
      ipcRenderer.on('actions:outcome', sub)
      return unsubscribe('actions:outcome', sub)
    }
  },
  // One durable projection for Web Use and Computer Use tabs/history.
  tasks: {
    list: (limit?: number): Promise<TaskRunSnapshot[]> => ipcRenderer.invoke('tasks:list', limit),
    remove: (taskIds: string[]): Promise<string[]> => ipcRenderer.invoke('tasks:remove', taskIds),
    retryAvailability: (taskId: string) => ipcRenderer.invoke('tasks:retry-availability', taskId),
    retry: (taskId: string, phaseIndex?: number) =>
      ipcRenderer.invoke('tasks:retry', taskId, phaseIndex),
    guideAvailability: (taskId: string) => ipcRenderer.invoke('tasks:guide-availability', taskId),
    guideTask: (taskId: string, input: TaskGuideInput) =>
      ipcRenderer.invoke('tasks:guide', taskId, input),
    onChanged: (cb: (task: TaskRunSnapshot) => void) => {
      const sub = (_e: unknown, task: TaskRunSnapshot): void => cb(task)
      ipcRenderer.on('tasks:changed', sub)
      return unsubscribe('tasks:changed', sub)
    },
    onRemoved: (cb: (taskIds: string[]) => void) => {
      const sub = (_e: unknown, taskIds: string[]): void => cb(taskIds)
      ipcRenderer.on('tasks:removed', sub)
      return unsubscribe('tasks:removed', sub)
    }
  },
  // Browser rail: one watched page and its task feed.
  browser: {
    // Report the watched pane's on-screen region so the live view docks to it
    // (null hides the view). Fire-and-forget on every mount/resize.
    setRegion: (
      owner: 'docked' | 'floating',
      rect: { x: number; y: number; width: number; height: number } | null
    ) => ipcRenderer.send('browser:set-region', owner, rect),
    newTab: (journeyId?: string): Promise<{ sessionId: string }> =>
      ipcRenderer.invoke('browser:new-tab', journeyId),
    openUrl: (url: string, journeyId?: string): Promise<{ sessionId: string } | null> =>
      ipcRenderer.invoke('browser:open-url', url, journeyId),
    getSessions: (): Promise<BrowserSessionsSnapshot> => ipcRenderer.invoke('browser:get-sessions'),
    activateSession: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke('browser:activate-session', sessionId),
    closeSession: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke('browser:close-session', sessionId),
    control: (action: BrowserControl, sessionId?: string): Promise<boolean> =>
      ipcRenderer.invoke('browser:control', action, sessionId),
    navigate: (address: string, sessionId?: string): Promise<{ ok: boolean; detail?: string }> =>
      ipcRenderer.invoke('browser:navigate', address, sessionId),
    reopen: (taskId?: string) => ipcRenderer.invoke('browser:reopen', taskId),
    listManualHistory: (): Promise<ManualBrowserHistoryEntry[]> =>
      ipcRenderer.invoke('browser:list-manual-history'),
    reopenManual: (historyId: string): Promise<{ sessionId: string } | null> =>
      ipcRenderer.invoke('browser:reopen-manual', historyId),
    reopenClosedTab: (): Promise<{ sessionId: string } | null> =>
      ipcRenderer.invoke('browser:reopen-closed-tab'),
    searchHistory: (query: string, before?: number): Promise<BrowserVisit[]> =>
      ipcRenderer.invoke('browser:history-search', query, before),
    removeHistory: (visitId: number): Promise<void> =>
      ipcRenderer.invoke('browser:history-remove', visitId),
    clearHistory: (since?: number): Promise<void> =>
      ipcRenderer.invoke('browser:history-clear', since),
    listBookmarks: (): Promise<BrowserBookmark[]> => ipcRenderer.invoke('browser:bookmarks-list'),
    toggleBookmark: (sessionId?: string): Promise<boolean> =>
      ipcRenderer.invoke('browser:bookmark-toggle', sessionId),
    removeBookmark: (bookmarkId: string): Promise<void> =>
      ipcRenderer.invoke('browser:bookmark-remove', bookmarkId),
    renameBookmark: (bookmarkId: string, title: string): Promise<void> =>
      ipcRenderer.invoke('browser:bookmark-rename', bookmarkId, title),
    listDownloads: (): Promise<BrowserDownload[]> => ipcRenderer.invoke('browser:downloads-list'),
    downloadAction: (
      downloadId: string,
      action: 'cancel' | 'pause' | 'resume' | 'open' | 'show' | 'clear'
    ): Promise<boolean> => ipcRenderer.invoke('browser:download-action', downloadId, action),
    find: (sessionId: string, query: string, forward = true, findNext = false): Promise<void> =>
      ipcRenderer.invoke('browser:find', sessionId, query, forward, findNext),
    stopFind: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke('browser:stop-find', sessionId),
    vaultState: (sessionId?: string): Promise<BrowserVaultState> =>
      ipcRenderer.invoke('browser:vault-state', sessionId),
    fillLogin: (sessionId: string, uuid: string): Promise<BrowserFillOutcome> =>
      ipcRenderer.invoke('browser:vault-fill', sessionId, uuid),
    sandboxProfiles: (): Promise<{ id: string; label: string; category: string }[]> =>
      ipcRenderer.invoke('browser:sandbox-profiles'),
    openSandboxProfile: (profileId: string): Promise<{ sessionId: string } | null> =>
      ipcRenderer.invoke('browser:open-sandbox-profile', profileId),
    importSources: (): Promise<BrowserImportSource[]> =>
      ipcRenderer.invoke('browser:import-sources'),
    importSites: (sourceId: string, profileDir: string): Promise<BrowserImportSite[]> =>
      ipcRenderer.invoke('browser:import-sites', sourceId, profileDir),
    importSignIns: (request: BrowserImportRequest): Promise<BrowserImportResult> =>
      ipcRenderer.invoke('browser:import-sign-ins', request),
    onDownloadsState: (cb: (downloads: BrowserDownload[]) => void) => {
      const sub = (_e: unknown, downloads: BrowserDownload[]): void => cb(downloads)
      ipcRenderer.on('browser:downloads-state', sub)
      return unsubscribe('browser:downloads-state', sub)
    },
    onBookmarksChanged: (cb: (bookmarks: BrowserBookmark[]) => void) => {
      const sub = (_e: unknown, bookmarks: BrowserBookmark[]): void => cb(bookmarks)
      ipcRenderer.on('browser:bookmarks-changed', sub)
      return unsubscribe('browser:bookmarks-changed', sub)
    },
    onFindResult: (cb: (result: BrowserFindResult) => void) => {
      const sub = (_e: unknown, result: BrowserFindResult): void => cb(result)
      ipcRenderer.on('browser:find-result', sub)
      return unsubscribe('browser:find-result', sub)
    },
    onCommand: (cb: (event: { sessionId: string; command: BrowserChromeCommand }) => void) => {
      const sub = (
        _e: unknown,
        event: { sessionId: string; command: BrowserChromeCommand }
      ): void => cb(event)
      ipcRenderer.on('browser:command', sub)
      return unsubscribe('browser:command', sub)
    },
    onSessionsState: (cb: (state: BrowserSessionsSnapshot) => void) => {
      const sub = (_e: unknown, state: BrowserSessionsSnapshot): void => cb(state)
      ipcRenderer.on('browser:sessions-state', sub)
      return unsubscribe('browser:sessions-state', sub)
    },
    onNavigationState: (cb: (state: BrowserNavigationState) => void) => {
      const sub = (_e: unknown, state: BrowserNavigationState): void => cb(state)
      ipcRenderer.on('browser:navigation-state', sub)
      return unsubscribe('browser:navigation-state', sub)
    },
    onStep: (cb: (step: unknown) => void) => {
      const sub = (_e: unknown, step: unknown): void => cb(step)
      ipcRenderer.on('browser:step', sub)
      return unsubscribe('browser:step', sub)
    },
    onTaskState: (cb: (state: BrowserTaskPointer & { sessionId: string }) => void) => {
      const sub = (_e: unknown, state: BrowserTaskPointer & { sessionId: string }): void =>
        cb(state)
      ipcRenderer.on('browser:task-state', sub)
      return unsubscribe('browser:task-state', sub)
    }
  },
  // Vision rail (R2-D): the supervised overlay's Stop/Pause/Resume + its feed.
  vision: {
    control: (command: 'stop' | 'pause' | 'takeover' | 'resume', taskId?: string) =>
      ipcRenderer.invoke('vision:control', command, taskId),
    showSupervisor: () => ipcRenderer.invoke('vision:supervisor:show'),
    dismissSupervisor: () => ipcRenderer.invoke('vision:supervisor:dismiss'),
    setSupervisorExpanded: (expanded: boolean) =>
      ipcRenderer.invoke('vision:supervisor:set-expanded', expanded),
    // The current run's state + step history, for a surface that mounts mid-task.
    getCurrent: () => ipcRenderer.invoke('vision:current'),
    onStep: (cb: (step: unknown) => void) => {
      const sub = (_e: unknown, step: unknown): void => cb(step)
      ipcRenderer.on('vision:step', sub)
      return unsubscribe('vision:step', sub)
    },
    onTaskState: (cb: (state: unknown) => void) => {
      const sub = (_e: unknown, state: unknown): void => cb(state)
      ipcRenderer.on('vision:task-state', sub)
      return unsubscribe('vision:task-state', sub)
    },
    onNotice: (cb: (notice: unknown) => void) => {
      const sub = (_e: unknown, notice: unknown): void => cb(notice)
      ipcRenderer.on('vision:notice', sub)
      return unsubscribe('vision:notice', sub)
    }
  },
  // Generic passthrough so pro renderer code can reach pro IPC channels without
  // the core preload bundle enumerating them.
  proInvoke: (channel: string, ...args: unknown[]) => {
    if (!liveProEntitled) return Promise.reject(new Error('Pro license required.'))
    return ipcRenderer.invoke(channel, ...args)
  },
  proOn: (channel: string, cb: (...a: unknown[]) => void) => {
    const sub = (_e: unknown, ...a: unknown[]): void => cb(...a)
    ipcRenderer.on(channel, sub)
    return unsubscribe(channel, sub)
  },
  proOff: (channel: string) => ipcRenderer.removeAllListeners(channel),
  /** Web Use or Computer Use settings changed, here or from a paired browser. */
  onTaskSettingsChanged: (
    callback: (change: { key: string; value: unknown }) => void
  ): (() => void) => {
    const listener = (_event: unknown, change: { key: string; value: unknown }): void =>
      callback(change)
    ipcRenderer.on('task-settings:changed', listener)
    return unsubscribe('task-settings:changed', listener)
  },
  // Loopback HTTP URL for seekable local media (meeting recordings) — <video>
  // can't reliably stream large files over the custom protocol, so use real HTTP.
  getMediaUrl: (absPath: string) => ipcRenderer.invoke('media:url', absPath),
  // Clipboard manager is a Pro feature: its renderer reaches IPC through the
  // generic proInvoke / proOn passthrough above (no dedicated namespace here).
  extractMemory: (text: string) => ipcRenderer.invoke('llm:extract', text),

  // Chat Summaries
  getChatSessions: () => ipcRenderer.invoke('db:get-chat-sessions'),
  getMemoriesForSession: (sessionId: string) =>
    ipcRenderer.invoke('db:get-memories-for-session', sessionId),
  getEntitiesForSession: (sessionId: string) =>
    ipcRenderer.invoke('db:get-entities-for-session', sessionId),
  summarizeSession: (sessionId: string) => ipcRenderer.invoke('llm:summarize-session', sessionId),
  deleteSession: (sessionId: string) => ipcRenderer.invoke('db:delete-session', sessionId),

  // RAG Chat - updated to support conversation history + live streaming
  ragChat: (
    query: string,
    appName?: string,
    conversationHistory?: { role: string; content: string }[],
    projectId?: string | null,
    conversationId?: string,
    noMemory?: boolean,
    streamId?: string,
    thinking?: boolean,
    images?: string[]
  ) =>
    ipcRenderer.invoke(
      'rag:chat',
      query,
      appName,
      conversationHistory,
      projectId,
      conversationId,
      noMemory,
      streamId,
      thinking,
      images
    ) as Promise<RagChatResultContract>,
  suggestNextChatMessage: (asked: string, answer: string): Promise<string | null> =>
    ipcRenderer.invoke('chat:suggest-next', asked, answer),
  /** The Ask box on "What it does for you": grounding plus conversation in, the answer out. */
  askGuide: (
    turns: { role: 'system' | 'user' | 'assistant'; content: string }[]
  ): Promise<{ answer: string } | { error: 'no-model' | 'failed' }> =>
    ipcRenderer.invoke('guide:ask', turns),
  /** The guide's question as a vector (its own search model, when on this computer), or null. */
  embedGuideQuestion: (question: string): Promise<number[] | null> =>
    ipcRenderer.invoke('guide:embed', question),
  // Live token/reasoning/step events for an in-flight ragChat (matched by streamId).
  onRagStream: (
    callback: (data: {
      streamId: string
      type:
        'content' | 'reasoning' | 'step' | 'tool_result' | 'image_request' | 'workspace' | 'done'
      text?: string
      step?: unknown
      call?: { name: string; result: string; status: 'completed' | 'failed' | 'pending' }
      request?: { prompt: string; enhancePrompt?: boolean }
      workspace?: unknown
      /** With 'done': the app's quit ended the reply before its first word. */
      stopped?: boolean
    }) => void
  ) => {
    const sub = (
      _: unknown,
      data: {
        streamId: string
        type:
          'content' | 'reasoning' | 'step' | 'tool_result' | 'image_request' | 'workspace' | 'done'
        text?: string
        step?: unknown
        call?: { name: string; result: string; status: 'completed' | 'failed' | 'pending' }
        request?: { prompt: string; enhancePrompt?: boolean }
        workspace?: unknown
        /** With 'done': the app's quit ended the reply before its first word. */
        stopped?: boolean
      }
    ): void => callback(data)
    ipcRenderer.on('rag:stream', sub)
    return unsubscribe('rag:stream', sub)
  },
  getActiveRagStreams: () =>
    ipcRenderer.invoke('rag:active-streams') as Promise<ActiveChatStreamContract[]>,
  // Stop an in-flight streaming turn; the partial answer is kept.
  cancelRag: (streamId: string) => ipcRenderer.send('rag:cancel', streamId),

  // RAG Conversation History
  createRagConversation: (
    id: string,
    title?: string,
    projectId?: string | null,
    surface?: 'chat' | 'god'
  ) => ipcRenderer.invoke('rag:create-conversation', id, title, projectId, surface),
  /**
   * One bounded page of the conversation list, newest first. Omit `page` for the newest page;
   * pass `updatedBefore` (the `updated_at` of the last row you hold) to continue.
   */
  getRagConversations: (
    projectId?: string | null,
    page?: { limit?: number; updatedBefore?: string },
    /** 'chat' leaves out God's conversations; 'god' lists only them. */
    surface?: 'chat' | 'god'
  ) => ipcRenderer.invoke('rag:get-conversations', projectId, page, surface),
  onRagConversationsChanged: (
    callback: (data: { conversationId: string; projectId: string | null }) => void
  ) => {
    const subscription = (
      _event: unknown,
      data: { conversationId: string; projectId: string | null }
    ): void => callback(data)
    ipcRenderer.on('rag:conversations-changed', subscription)
    return unsubscribe('rag:conversations-changed', subscription)
  },
  /** Conversation ids whose message content matches, bounded. */
  searchRagConversationIds: (query: string, limit?: number) =>
    ipcRenderer.invoke('rag:search-conversation-ids', query, limit),
  setRagConversationProject: (id: string, projectId: string | null) =>
    ipcRenderer.invoke('rag:set-conversation-project', id, projectId),
  getRagConversation: (id: string) => ipcRenderer.invoke('rag:get-conversation', id),
  getRagMessages: (conversationId: string) =>
    ipcRenderer.invoke('rag:get-messages', conversationId),
  addRagMessage: (
    conversationId: string,
    role: 'user' | 'assistant',
    content: string,
    context?: unknown,
    placement?: { keepShownVersion?: boolean }
  ) => ipcRenderer.invoke('rag:add-message', conversationId, role, content, context, placement),
  updateRagMessage: (
    conversationId: string,
    messageId: string,
    content: string,
    context?: unknown
  ) => ipcRenderer.invoke('rag:update-message', conversationId, messageId, content, context),
  truncateRagMessages: (conversationId: string, keepCount: number) =>
    ipcRenderer.invoke('rag:truncate-messages', conversationId, keepCount),
  prepareAnswerVersion: (conversationId: string, ofUuid: string): Promise<boolean> =>
    ipcRenderer.invoke('rag:prepare-answer-version', conversationId, ofUuid),
  addRagMessageVersion: (
    conversationId: string,
    ofUuid: string,
    role: 'user' | 'assistant',
    content: string,
    context?: unknown
  ): Promise<{ id: number; uuid: string } | null> =>
    ipcRenderer.invoke('rag:add-message-version', conversationId, ofUuid, role, content, context),
  selectRagMessageVersion: (
    conversationId: string,
    uuid: string,
    direction: number
  ): Promise<boolean> => ipcRenderer.invoke('rag:select-version', conversationId, uuid, direction),
  updateRagConversationTitle: (id: string, title: string) =>
    ipcRenderer.invoke('rag:update-conversation-title', id, title),
  deleteRagConversation: (id: string) => ipcRenderer.invoke('rag:delete-conversation', id),

  // Entities
  deleteEntity: (entityId: number) => ipcRenderer.invoke('db:delete-entity', entityId),

  // User Profile
  getUserProfile: () => ipcRenderer.invoke('db:get-user-profile'),
  saveUserProfile: (profile: Record<string, unknown>) =>
    ipcRenderer.invoke('db:save-user-profile', profile),

  // App Settings
  /** The port the gateway bound (it moves off 7878 when that port is taken). */
  gatewayPort: (): Promise<number> => ipcRenderer.invoke('gateway:port'),
  gatewayApiKeys: (): Promise<GatewayApiKeySettingsContract> =>
    ipcRenderer.invoke('gateway:keys:list'),
  setGatewayApiKeyRequired: (enabled: boolean): Promise<GatewayApiKeySettingsContract> =>
    ipcRenderer.invoke('gateway:keys:required', enabled),
  createGatewayApiKey: (
    name: string,
    expiresAt: number | null,
    replaceId?: string
  ): Promise<{ key: string; settings: GatewayApiKeySettingsContract }> =>
    ipcRenderer.invoke('gateway:keys:create', name, expiresAt, replaceId),
  revokeGatewayApiKey: (id: string): Promise<GatewayApiKeySettingsContract> =>
    ipcRenderer.invoke('gateway:keys:revoke', id),
  keepLoadedModels: (): Promise<KeepLoadedStateContract> =>
    ipcRenderer.invoke('gateway:keep-loaded:get'),
  previewKeepLoadedModels: (ids: string[]): Promise<KeepLoadedStateContract> =>
    ipcRenderer.invoke('gateway:keep-loaded:preview', ids),
  setKeepLoadedModels: (ids: string[]): Promise<KeepLoadedStateContract> =>
    ipcRenderer.invoke('gateway:keep-loaded:set', ids),
  keepLoadedEngineUpdateReady: (): Promise<boolean> =>
    ipcRenderer.invoke('gateway:keep-loaded:engine-update-ready'),
  restartKeepLoadedModels: (): Promise<KeepLoadedStateContract> =>
    ipcRenderer.invoke('gateway:keep-loaded:restart'),
  onKeepLoadedEngineUpdate: (callback: () => void): (() => void) => {
    const subscription = (): void => callback()
    ipcRenderer.on('gateway:keep-loaded:engine-update', subscription)
    return unsubscribe('gateway:keep-loaded:engine-update', subscription)
  },
  // True when this profile already holds chats or a chosen model (onboarding was done before).
  hasUserData: (): Promise<boolean> => ipcRenderer.invoke('app:has-user-data'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  // Opens the extension's store page for this computer's default browser.
  getExtension: (): Promise<void> => ipcRenderer.invoke('extension-bridge:get'),
  aiLogsList: (
    query: import('../shared/ai-request-log').AILogQuery = {}
  ): Promise<import('../shared/ai-request-log').AILogPage> =>
    ipcRenderer.invoke('ai-logs:list', query),
  aiLogsDetail: (id: string): Promise<import('../shared/ai-request-log').AIRequestRecord | null> =>
    ipcRenderer.invoke('ai-logs:detail', id),
  aiLogsAttachment: (id: string, asset: string): Promise<string | null> =>
    ipcRenderer.invoke('ai-logs:attachment', id, asset),
  aiLogsClear: (): Promise<void> => ipcRenderer.invoke('ai-logs:clear'),
  aiLogsRelated: (id: string): Promise<import('../shared/ai-request-log').AIRequestSummary[]> =>
    ipcRenderer.invoke('ai-logs:related', id),
  aiLogsOpenWindow: (): Promise<void> => ipcRenderer.invoke('ai-logs:open-window'),
  saveSetting: (key: string, value: unknown) => ipcRenderer.invoke('settings:save', key, value),
  spellcheckEnabled: (): Promise<boolean> => ipcRenderer.invoke('spellcheck:enabled'),
  consoleEnroll: (url: string, token: string) => ipcRenderer.invoke('console:enroll', url, token),
  consoleStatus: () => ipcRenderer.invoke('console:status'),
  consoleSyncNow: () => ipcRenderer.invoke('console:sync-now'),
  consoleDisconnect: () => ipcRenderer.invoke('console:disconnect'),

  // Prompts
  getPrompts: () => ipcRenderer.invoke('prompts:get-all'),
  savePrompt: (key: string, value: string) => ipcRenderer.invoke('prompts:save', key, value),
  resetPrompt: (key: string) => ipcRenderer.invoke('prompts:reset', key),

  // Auto-update — fired when a new version finished downloading and is staged.
  // installUpdate() forces the quit+swap (Squirrel only applies on a graceful
  // quit; a force-kill would otherwise leave the download unapplied).
  onUpdateDownloaded: (callback: (data: { version: string }) => void) => {
    const subscription = (_event: unknown, data: { version: string }): void => callback(data)
    ipcRenderer.on('update:downloaded', subscription)
    return unsubscribe('update:downloaded', subscription)
  },
  getStagedUpdateVersion: () => ipcRenderer.invoke('update:staged-version'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  // Software-update controls for Settings: current version + auto-update toggle,
  // Per-modality runtime residency (on-demand vs resident/in-memory).
  residencyGet: () => ipcRenderer.invoke('runtime:residency:get'),
  residencySet: (modality: string, mode: string) =>
    ipcRenderer.invoke('runtime:residency:set', modality, mode),
  backendChoices: (): Promise<
    Record<import('@offgrid/models').BackendModality, import('@offgrid/models').BackendChoice[]>
  > => ipcRenderer.invoke('runtime:backend:choices'),
  engines: (): Promise<import('../shared/engines-report').EnginesReport> =>
    ipcRenderer.invoke('runtime:engines'),
  backendRetry: (modality: string): Promise<void> =>
    ipcRenderer.invoke('runtime:backend:retry', modality),
  backendPreferencesGet: () => ipcRenderer.invoke('runtime:backend:get'),
  backendPreferenceSet: (modality: string, preference: string) =>
    ipcRenderer.invoke('runtime:backend:set', modality, preference),
  // Detect this machine's processors and apply the fastest settings to every modality.
  applyBestSettings: () => ipcRenderer.invoke('runtime:best-settings:apply'),
  bestSettingsStatus: () => ipcRenderer.invoke('runtime:best-settings:status'),
  // Unload a modality's model from memory now (free RAM); reloads on next use.
  unloadRuntime: (modality: string) => ipcRenderer.invoke('runtime:unload', modality),
  // Pipeline queue config (serialize heavy jobs; let speech coexist) + live state.
  queueConfigGet: () => ipcRenderer.invoke('queue:config:get'),
  queueConfigSet: (patch: { enabled?: boolean; tier1Coexists?: boolean }) =>
    ipcRenderer.invoke('queue:config:set', patch),
  queueState: () => ipcRenderer.invoke('queue:state'),
  // and a manual "check for updates" that resolves with a definite status.
  updateGetPrefs: () => ipcRenderer.invoke('update:get-prefs'),
  updateDownloadProgress: () => ipcRenderer.invoke('update:download-progress'),
  onUpdateDownloadProgress: (
    callback: (data: {
      bytesPerSecond: number
      percent: number
      total: number
      transferred: number
      status: 'downloading' | 'completed' | 'failed'
      version: string | null
      error?: string
      notInstalled?: boolean
    }) => void
  ) => {
    const listener = (_event: unknown, data: Parameters<typeof callback>[0]): void => callback(data)
    ipcRenderer.on('update:download-progress', listener)
    return unsubscribe('update:download-progress', listener)
  },
  updateSetAuto: (on: boolean) => ipcRenderer.invoke('update:set-auto', on),
  updateSetChannel: (channel: 'stable' | 'beta') =>
    ipcRenderer.invoke('update:set-channel', channel),
  updateDownload: (version: string) => ipcRenderer.invoke('update:download', version),
  updateSkipVersion: (version: string) => ipcRenderer.invoke('update:skip-version', version),
  updateClearSkippedVersion: () => ipcRenderer.invoke('update:clear-skipped-version'),
  updateListVersions: () => ipcRenderer.invoke('update:list-versions'),
  updateDownloadVersion: (version: string) =>
    ipcRenderer.invoke('update:download-version', version),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),

  // Notification Events — only unrelated informational items such as new to-dos.
  onNewAction: (
    callback: (data: {
      actionId: number
      text: string
      due: string | null
      entityName: string | null
      sourceApp: string
    }) => void
  ) => {
    const subscription = (
      _event: unknown,
      data: {
        actionId: number
        text: string
        due: string | null
        entityName: string | null
        sourceApp: string
      }
    ): void => callback(data)
    ipcRenderer.on('notification:new-action', subscription)
    return unsubscribe('notification:new-action', subscription)
  },

  // Permission APIs
  getPermissionStatus: () => ipcRenderer.invoke('permissions:get-status'),
  requestAccessibilityPermission: () => ipcRenderer.invoke('permissions:request-accessibility'),
  requestScreenRecordingPermission: () =>
    ipcRenderer.invoke('permissions:request-screen-recording'),
  openAccessibilitySettings: () => ipcRenderer.invoke('permissions:open-accessibility-settings'),
  openScreenRecordingSettings: () =>
    ipcRenderer.invoke('permissions:open-screen-recording-settings'),
  relaunchForPermissions: () => ipcRenderer.invoke('permissions:relaunch'),
  openMicrophoneSettings: () => ipcRenderer.invoke('permissions:open-microphone-settings'),
  snapPlugFix: (plug: 'audio-record' | 'camera') =>
    ipcRenderer.invoke('permissions:snap-plug-fix', plug),
  openLocalNetworkSettings: () => ipcRenderer.invoke('permissions:open-local-network-settings'),
  openFilesAndFoldersSettings: () =>
    ipcRenderer.invoke('permissions:open-files-and-folders-settings'),
  getAppVersion: () => ipcRenderer.invoke('app:version'),
  openExternal: (url: string) => ipcRenderer.invoke('app:open-external', url),

  // Model Download APIs
  checkModelStatus: () => ipcRenderer.invoke('model:check-status'),
  onModelDownloadProgress: (
    callback: (data: {
      modelName: string
      percent: number
      status?: 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled'
      downloadedMB: string
      totalMB: string
      downloadedBytes?: number
      totalBytes?: number
      bytesPerSecond?: number
    }) => void
  ) => {
    const subscription = (
      _event: unknown,
      data: {
        modelName: string
        percent: number
        downloadedMB: string
        totalMB: string
        downloadedBytes?: number
        totalBytes?: number
        bytesPerSecond?: number
      }
    ): void => callback(data)
    ipcRenderer.on('model:download-progress', subscription)
    return unsubscribe('model:download-progress', subscription)
  },

  // "Get faster answers" above the message box
  fasterAnswers: {
    status: (again?: boolean): Promise<FasterAnswersStatus> =>
      ipcRenderer.invoke('faster-answers:status', again),
    accept: (answer?: TimedAnswer): Promise<FasterAnswersStatus> =>
      ipcRenderer.invoke('faster-answers:accept', answer),
    turnOn: (): Promise<FasterAnswersStatus> => ipcRenderer.invoke('faster-answers:turn-on'),
    time: (answer: TimedAnswer): Promise<FasterAnswersStatus> =>
      ipcRenderer.invoke('faster-answers:time', answer),
    close: (answer?: TimedAnswer): Promise<FasterAnswersStatus> =>
      ipcRenderer.invoke('faster-answers:close', answer),
    freeSpace: (): Promise<FasterAnswersStatus> => ipcRenderer.invoke('faster-answers:free-space')
  },

  // Off Grid AI model catalog (text, vision, image, voice, transcription)
  getModelCatalog: () => ipcRenderer.invoke('models:catalog'),
  checkForNewModels: () => ipcRenderer.invoke('models:check-for-new'),
  getInstalledModels: () => ipcRenderer.invoke('models:installed'),
  getModelVisionStatus: () => ipcRenderer.invoke('models:vision-status'),
  searchModels: (query: string, kind?: string, families?: string[]) =>
    ipcRenderer.invoke('models:search', query, kind, families),
  getModelFiles: (modelId: string) => ipcRenderer.invoke('models:files', modelId),
  /** The same model for this computer's other engines (MLX, LiteRT). */
  getEngines: () => ipcRenderer.invoke('models:engines'),
  getModelsWithEngine: (query: string, engine: 'litert' | 'mlx') =>
    ipcRenderer.invoke('models:with-engine', query, engine),
  getEngineVersions: (modelId: string) => ipcRenderer.invoke('models:engine-versions', modelId),
  downloadModel: (modelId: string, fileName?: string) =>
    ipcRenderer.invoke('models:download', modelId, fileName),
  cancelModelDownload: (modelId: string) => ipcRenderer.invoke('models:cancel-download', modelId),
  deleteModel: (modelId: string) => ipcRenderer.invoke('models:delete', modelId),
  // `source` is where the pick was made, for opt-in usage data (`model_selected`).
  setActiveModel: (modelId: string, source?: ModelPickSource) =>
    ipcRenderer.invoke('models:set-active', modelId, source),
  // Activate any model for its type. A dual-capability model can name the rail
  // that the user selected; main validates that rail against the catalog.
  activateModel: (modelId: string, requestedKind?: string, source?: ModelPickSource) =>
    ipcRenderer.invoke('models:activate', modelId, requestedKind, source),
  getActiveModel: () => ipcRenderer.invoke('models:get-active'),
  getActiveModelIds: () => ipcRenderer.invoke('models:active-ids'),
  setActiveModalModel: (kind: string, modelId: string | null, source?: ModelPickSource) =>
    ipcRenderer.invoke('models:set-active-modal', kind, modelId, source),
  getActiveModalities: () => ipcRenderer.invoke('models:active-modalities'),
  getComputerUseActiveModels: () => ipcRenderer.invoke('models:computer-use-active'),
  getWebUseActiveModels: () => ipcRenderer.invoke('models:web-use-active'),
  getTaskRoles: () => ipcRenderer.invoke('models:task-roles'),
  setTaskRole: (
    task: 'computer_use' | 'web_use',
    role: 'decision' | 'grounding',
    modelId: string
  ) => ipcRenderer.invoke('models:set-task-role', task, role, modelId),
  onModelProgress: (
    callback: (data: {
      modelId: string
      percent?: number
      status?: 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled'
      currentFile?: string
      downloadedMB?: string
      totalMB?: string
      downloadedBytes?: number
      totalBytes?: number
      bytesPerSecond?: number
      error?: string
    }) => void
  ) => {
    const subscription = (
      _event: unknown,
      data: {
        modelId: string
        percent?: number
        status?: 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled'
        currentFile?: string
        downloadedMB?: string
        totalMB?: string
        downloadedBytes?: number
        totalBytes?: number
        bytesPerSecond?: number
        error?: string
      }
    ): void => callback(data)
    ipcRenderer.on('model:download-progress', subscription)
    return unsubscribe('model:download-progress', subscription)
  },

  startupStatus: (): Promise<StartupSnapshot> => ipcRenderer.invoke('app:startup-status'),
  onStartupStatusChanged: (callback: (snapshot: StartupSnapshot) => void) => {
    const subscription = (_event: unknown, snapshot: StartupSnapshot): void => callback(snapshot)
    ipcRenderer.on('app:startup-status-changed', subscription)
    return unsubscribe('app:startup-status-changed', subscription)
  },

  // Setup + system health
  chatHealth: (): Promise<SystemHealthComponentContract> =>
    ipcRenderer.invoke('system:chat-health'),
  onChatHealthChanged: (callback: (health: SystemHealthComponentContract) => void) => {
    const subscription = (_event: unknown, health: SystemHealthComponentContract): void =>
      callback(health)
    ipcRenderer.on('system:chat-health-changed', subscription)
    return unsubscribe('system:chat-health-changed', subscription)
  },
  runtimeBackends: (): Promise<RuntimeBackend[]> => ipcRenderer.invoke('system:runtime-backends'),
  performancePack: {
    status: (): Promise<PerformancePackStatus> => ipcRenderer.invoke('performance-pack:status'),
    start: (): Promise<PerformancePackStatus> => ipcRenderer.invoke('performance-pack:start'),
    pause: (): Promise<PerformancePackStatus> => ipcRenderer.invoke('performance-pack:pause'),
    onChanged: (callback: (status: PerformancePackStatus) => void): (() => void) => {
      const subscription = (_event: unknown, status: PerformancePackStatus): void =>
        callback(status)
      ipcRenderer.on('performance-pack:changed', subscription)
      return unsubscribe('performance-pack:changed', subscription)
    }
  },
  engineUpdates: {
    status: (): Promise<EngineUpdateStatus> => ipcRenderer.invoke('engine-updates:status'),
    check: (): Promise<EngineUpdateStatus> => ipcRenderer.invoke('engine-updates:check'),
    setEnabled: (enabled: boolean): Promise<EngineUpdateStatus> =>
      ipcRenderer.invoke('engine-updates:set-enabled', enabled),
    onChanged: (callback: (status: EngineUpdateStatus) => void): (() => void) => {
      const subscription = (_event: unknown, status: EngineUpdateStatus): void => callback(status)
      ipcRenderer.on('engine-updates:changed', subscription)
      return unsubscribe('engine-updates:changed', subscription)
    }
  },
  mlxEngine: {
    status: (): Promise<MlxEngineStatus | undefined> => ipcRenderer.invoke('mlx-engine:status'),
    install: (): Promise<MlxEngineStatus | undefined> => ipcRenderer.invoke('mlx-engine:install'),
    onChanged: (callback: (status: MlxEngineStatus | undefined) => void): (() => void) => {
      const subscription = (_event: unknown, status: MlxEngineStatus | undefined): void =>
        callback(status)
      ipcRenderer.on('mlx-engine:changed', subscription)
      return unsubscribe('mlx-engine:changed', subscription)
    }
  },
  systemHealth: (): Promise<SystemHealthContract> => ipcRenderer.invoke('system:health'),
  setupRecommendation: (mode?: string) => ipcRenderer.invoke('setup:recommendation', mode),
  setupPlan: (mode?: string) => ipcRenderer.invoke('setup:plan', mode),
  chatVisionAvailable: () => ipcRenderer.invoke('model:chat-vision'),
  writeClipboardText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text),
  readClipboardText: (): Promise<string> => ipcRenderer.invoke('clipboard:read-text'),
  cancelSetupDownload: (modelId: string) => ipcRenderer.invoke('setup:cancel-download', modelId),
  /** Downloads the starter chat model and makes it active, unless a chat model is already active. */
  setupQuickStart: (): Promise<{
    success: boolean
    error?: string
    modelId?: string
    modelName?: string
  }> => ipcRenderer.invoke('setup:quick-start'),
  autoConfigure: (selectedModelIds?: string[], mode?: 'conservative' | 'balanced' | 'extreme') =>
    ipcRenderer.invoke('setup:auto-configure', selectedModelIds, mode),
  restartComponent: (id: string) => ipcRenderer.invoke('system:restart', id),
  estimateModelFit: (modelId: string) => ipcRenderer.invoke('system:estimate-fit', modelId),

  // Storage + download manager
  getStorageInfo: () => ipcRenderer.invoke('models:storage'),
  chooseModelDirectory: () => ipcRenderer.invoke('models:choose-directory'),
  restartForModelDirectory: () => ipcRenderer.invoke('models:restart-for-directory'),
  getModelScanFolders: () => ipcRenderer.invoke('models:scan-folders'),
  addModelScanFolder: () => ipcRenderer.invoke('models:add-scan-folder'),
  removeModelScanFolder: (directory: string) =>
    ipcRenderer.invoke('models:remove-scan-folder', directory),
  onModelInventoryChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('models:inventory-changed', listener)
    return () => ipcRenderer.removeListener('models:inventory-changed', listener)
  },
  onChatModelChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('models:chat-model-changed', listener)
    return () => ipcRenderer.removeListener('models:chat-model-changed', listener)
  },
  getEmbeddingModelChoices: () => ipcRenderer.invoke('models:embedding-choices'),
  chooseEmbeddingModel: (id: string) => ipcRenderer.invoke('models:choose-embedding', id),
  cancelEmbeddingRebuild: () =>
    ipcRenderer.invoke('models:cancel-embedding-rebuild') as Promise<{
      canceled?: boolean
      error?: string
    }>,
  getEmbeddingRebuildStatus: () => ipcRenderer.invoke('models:embedding-rebuild-status'),
  onEmbeddingRebuildStatusChanged: (
    callback: (
      status: import('../shared/embedding-rebuild-contract').EmbeddingRebuildStatus
    ) => void
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      status: import('../shared/embedding-rebuild-contract').EmbeddingRebuildStatus
    ): void => callback(status)
    ipcRenderer.on('models:embedding-rebuild-status-changed', listener)
    return () => ipcRenderer.removeListener('models:embedding-rebuild-status-changed', listener)
  },
  deleteOrphans: () => ipcRenderer.invoke('models:delete-orphans'),
  listDownloads: () => ipcRenderer.invoke('models:downloads'),
  retryDownload: (modelId: string) => ipcRenderer.invoke('models:retry-download', modelId),
  clearDownload: (modelId: string) => ipcRenderer.invoke('models:clear-download', modelId),
  clearDownloads: () => ipcRenderer.invoke('models:clear-downloads'),
  clearAppCache: () =>
    ipcRenderer.invoke(CACHE_CLEANUP_CHANNEL) as Promise<CacheCleanupResultContract>,
  importLocalModel: () => ipcRenderer.invoke('models:import'),

  // Data & privacy
  getDataSummary: () => ipcRenderer.invoke('data:summary'),
  clearDataCategory: (id: string, olderThanDays?: number) =>
    ipcRenderer.invoke('data:clear', id, olderThanDays),
  deleteAllData: () => ipcRenderer.invoke('data:delete-all'),
  exportBackup: () =>
    ipcRenderer.invoke(BACKUP_EXPORT_ALL_CHANNEL) as Promise<BackupDeliveryContract | null>,
  importBackup: () =>
    ipcRenderer.invoke(BACKUP_IMPORT_CHANNEL) as Promise<BackupRestoreSummaryContract | null>,
  onSetupProgress: (callback: (data: unknown) => void) => {
    const subscription = (_event: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('setup:progress', subscription)
    return unsubscribe('setup:progress', subscription)
  },

  // --- Agentic tool-calling (built-in tools) ---
  listTools: () => ipcRenderer.invoke('tools:list'),
  setToolEnabled: (name: string, enabled: boolean) =>
    ipcRenderer.invoke('tools:set-enabled', name, enabled),
  toolChat: (
    query: string,
    history?: { role: string; content: string }[],
    opts?: {
      assistantOnly?: boolean
      allTools?: boolean
      connectors?: boolean
      conversationId?: string
      projectId?: string
      allMemory?: boolean
      images?: string[]
      imageAvailable?: boolean
      videoAvailable?: boolean
      streamId?: string
      thinking?: boolean
      context?: string
      rules?: readonly string[]
      /** A split-view pane's own remote model, for this turn only. */
      modelReference?: string
      /** Documents attached to this message; earlier ones are read from the conversation. */
      documents?: {
        documentId?: string
        name: string
        kind: string
        text?: string
        path?: string
      }[]
    }
  ) => ipcRenderer.invoke('tools:chat', query, history, opts),

  // --- LLM inference settings ---
  /** A split-view pane passes its own model reference, so per-model values (thinking) are that model's. */
  getLlmSettings: (modelReference?: string) =>
    ipcRenderer.invoke('llm:get-settings', modelReference),
  /** How the active text model takes thinking: none, on/off, effort levels or a token budget. */
  getThinkingSupport: (): Promise<import('@offgrid/models').ThinkingSupport> =>
    ipcRenderer.invoke('llm:thinking-support'),
  setLlmSettings: (
    s: {
      temperature?: number
      ctxSize?: number
      topP?: number
      topK?: number
      minP?: number
      repeatPenalty?: number
      maxTokens?: number
      maxToolCalls?: number
      reasoningBudget?: number
      /** The active model's own thinking switch. */
      thinking?: boolean
      systemPrompt?: string
      kvCacheType?: 'f16' | 'q8_0' | 'q4_0'
      flashAttn?: boolean
      gpuLayers?: number | null
      gpuPlacement?: 'auto' | 'manual'
      threads?: number
      batchSize?: number
      speculativeDecoding?: 'off' | 'ngram' | 'mtp' | 'draft' | 'dflash'
      speculativeDraftMax?: number
      draftModel?: string
      performanceMode?: 'conservative' | 'balanced' | 'extreme'
      gatewayMode?: 'single' | 'team'
      gatewayClients?: number | null
    },
    modelReference?: string
  ) => ipcRenderer.invoke('llm:set-settings', s, modelReference),
  getRemoteVisionServer: () => ipcRenderer.invoke('vision:remote-server:get'),
  setRemoteVisionServer: (update: RemoteVisionServerUpdate) =>
    ipcRenderer.invoke('vision:remote-server:set', update),
  testRemoteVisionServer: (update: RemoteVisionServerUpdate) =>
    ipcRenderer.invoke('vision:remote-server:test', update),
  probeRemoteImageInput: (
    update: RemoteVisionServerUpdate,
    modelId: string
  ): Promise<boolean | null> =>
    ipcRenderer.invoke('vision:remote-server:probe-images', update, modelId),
  removeRemoteVisionServer: (serverId: string) =>
    ipcRenderer.invoke('vision:remote-server:remove', serverId),
  // Cleanly unload the chat engine so it releases the model port (for LM Studio / another tool)
  // without force-quitting. Resolves once the port is freed (or reports it couldn't be).
  unloadLlmEngine: (): Promise<{ outcome: string; portFree: boolean }> =>
    ipcRenderer.invoke('llm:unload'),

  // --- Canvas / artifacts sandbox runtime + library ---
  artifactRuntime: (kind: ArtifactKindContract) => ipcRenderer.invoke('artifacts:runtime', kind),
  createArtifactPreview: (documentHtml: string) =>
    ipcRenderer.invoke('artifacts:preview:create', documentHtml),
  revokeArtifactPreview: (url: string) => ipcRenderer.invoke('artifacts:preview:revoke', url),
  // Kind union MUST match the renderer's `saveArtifact` contract in
  // src/renderer/src/env.d.ts (text/image are real artifact kinds). Guarded by
  // src/main/__tests__/ipc-type-parity.test.ts.
  saveArtifact: (a: {
    kind: 'html' | 'svg' | 'mermaid' | 'react' | 'text' | 'image'
    code: string
    title?: string
    conversationId?: string
    projectId?: string | null
  }) => ipcRenderer.invoke('artifacts:save', a),
  listArtifacts: (scope?: { conversationId?: string; projectId?: string | null }) =>
    ipcRenderer.invoke('artifacts:list', scope),
  deleteArtifact: (id: string) => ipcRenderer.invoke('artifacts:delete', id),

  // --- File attachments → text ---
  processFile: (bytes: ArrayBuffer, name: string) =>
    ipcRenderer.invoke('files:process', bytes, name),
  /** The file's location on disk when it came from a pick or a drop; '' for in-memory blobs. */
  filePath: (file: File): string => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  /** Read a picked or dropped file where it is, so a large document never crosses IPC as bytes. */
  processFilePath: (filePath: string, name: string) =>
    ipcRenderer.invoke('files:process-path', filePath, name),

  // --- Documents in a chat ---
  documents: {
    list: (conversationId: string) => ipcRenderer.invoke('documents:list', conversationId),
    setExcluded: (conversationId: string, documentId: string, excluded: boolean) =>
      ipcRenderer.invoke('documents:set-excluded', conversationId, documentId, excluded),
    onProgress: (
      callback: (progress: {
        id: string
        name: string
        phase: 'reading' | 'ocr' | 'indexing' | 'ready' | 'failed'
        done: number
        total: number
        pageCount: number
        error?: string
      }) => void
    ) => {
      const sub = (_: unknown, progress: Parameters<typeof callback>[0]): void => callback(progress)
      ipcRenderer.on('documents:progress', sub)
      return unsubscribe('documents:progress', sub)
    }
  },
  fileDataUrl: (path: string) => ipcRenderer.invoke('files:data-url', path),

  // --- Skills ---
  listSkills: () => ipcRenderer.invoke('skills:list'),
  getSkill: (name: string) => ipcRenderer.invoke('skills:get', name),
  saveSkill: (input: {
    name: string
    description: string
    instructions: string
    originalName?: string
    trigger?:
      | { kind: 'schedule'; at: string }
      | { kind: 'keyword'; keywords: string[] }
      | { kind: 'event'; on: 'calendar' | 'approval' }
      | null
    action?: string
    connectors?: boolean
  }) => ipcRenderer.invoke('skills:save', input),
  deleteSkill: (name: string) => ipcRenderer.invoke('skills:delete', name),
  skillsDir: () => ipcRenderer.invoke('skills:dir'),
  pickLocalFolder: (input?: { title?: string; defaultPath?: string }) =>
    ipcRenderer.invoke('filesystem:pick-folder', input),

  // --- Voice input (speech-to-text via whisper) ---
  transcribeAudio: (audio: ArrayBuffer | Uint8Array, ext: string, requestId: string) =>
    ipcRenderer.invoke('voice:transcribe', audio, ext, requestId),
  cancelTranscription: (requestId: string): Promise<boolean> =>
    ipcRenderer.invoke('voice:cancel-transcription', requestId),
  // Provenance + picker options: which STT engine + model would run right now, and the installed
  // transcription models a picker can switch to (switch via setActiveModalModel('transcription')).
  getTranscriptionInfo: (): Promise<{
    engine: 'whisper' | 'parakeet' | 'qwen3-asr' | 'remote'
    modelId: string | null
    label: string
    language: string
    languages: { code: string; label: string }[]
    options: { id: string | null; name: string; active: boolean }[]
    selectedId: string | null
    /** A speech model is there (or a remote server transcribes). */
    modelReady?: boolean
  }> => ipcRenderer.invoke('transcription:active-info'),

  // --- Voice output (text-to-speech via Kokoro) ---
  ttsVoices: () => ipcRenderer.invoke('tts:voices'),
  parakeetAvailable: (): Promise<boolean> => ipcRenderer.invoke('transcription:parakeet-available'),
  /** Parakeet or Qwen3-ASR failed on a recording and Whisper transcribed it instead. */
  onTranscriptionFallback: (
    callback: (notice: { engine: 'parakeet' | 'qwen3-asr'; reason: string }) => void
  ) => {
    const subscription = (
      _event: unknown,
      notice: { engine: 'parakeet' | 'qwen3-asr'; reason: string }
    ): void => callback(notice)
    ipcRenderer.on('transcription:fallback', subscription)
    return unsubscribe('transcription:fallback', subscription)
  },
  prepareTtsVoice: (voice: string) => ipcRenderer.invoke('tts:prepare-voice', voice),
  /** A reply was in a language whose voice is not downloaded yet; it was spoken in the usual one. */
  onTtsVoiceOffer: (
    callback: (offer: { id: string; label: string; languageLabel: string; bytes: number }) => void
  ) => {
    const listener = (
      _event: unknown,
      offer: { id: string; label: string; languageLabel: string; bytes: number }
    ): void => callback(offer)
    ipcRenderer.on('tts:voice-offer', listener)
    return unsubscribe('tts:voice-offer', listener)
  },
  onTtsVoiceProgress: (
    callback: (data: {
      voiceId?: string
      progress: number | null
      downloadedBytes?: number
      totalBytes?: number | null
      bytesPerSecond?: number
      currentAsset?: string
    }) => void
  ) => {
    const listener = (
      _event: unknown,
      data: {
        voiceId?: string
        progress: number | null
        downloadedBytes?: number
        totalBytes?: number | null
        bytesPerSecond?: number
        currentAsset?: string
      }
    ): void => callback(data)
    ipcRenderer.on('tts:voice-progress', listener)
    return unsubscribe('tts:voice-progress', listener)
  },
  /**
   * Speak `text`; resolves with the whole clip. With `onPass`, each finished pass of a reply that
   * is spoken in several arrives first, so playback can start before the whole clip is made.
   * `stopKey` is any name of your own: `stopSpeaking` with it ends this one.
   */
  speak: (
    text: string,
    voice?: string,
    onPass?: (pass: { index: number; count: number; dataUrl: string }) => void,
    stopKey?: string
  ): Promise<{ dataUrl: string }> => {
    if (!onPass) return ipcRenderer.invoke('tts:speak', text, voice, undefined, stopKey)
    const key = `speak-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const listener = (
      _event: unknown,
      pass: { key: string; index: number; count: number; dataUrl: string }
    ): void => {
      if (pass.key === key) onPass({ index: pass.index, count: pass.count, dataUrl: pass.dataUrl })
    }
    ipcRenderer.on('tts:speech-pass', listener)
    const stop = unsubscribe('tts:speech-pass', listener)
    return ipcRenderer.invoke('tts:speak', text, voice, key, stopKey).finally(stop)
  },
  stopSpeaking: (stopKey: string): void => ipcRenderer.send('tts:stop', stopKey),
  saveVoiceRecording: (audio: Uint8Array, extension: string): Promise<string> =>
    ipcRenderer.invoke('voice:save-recording', audio, extension),

  // --- On-device image generation (stable-diffusion.cpp) ---
  imageGenStatus: (): Promise<{
    available: boolean
    models: string[]
    active: string | null
    reason?: string
    /** Display name per entry of `models`: screens show these, never the file names. */
    modelNames: Record<string, string>
  } | null> => ipcRenderer.invoke('imagegen:status'),
  imageGenJobStatus: () => ipcRenderer.invoke('imagegen:job-status'),
  cancelImageGen: () => ipcRenderer.invoke('imagegen:cancel'),
  imageGenConversationPersisted: (conversationId: string, messageId?: string) =>
    ipcRenderer.invoke('imagegen:conversation-persisted', conversationId, messageId),
  listGeneratedImages: (scope?: { conversationId?: string; projectId?: string | null }) =>
    ipcRenderer.invoke('imagegen:list', scope),
  styleThumbs: () => ipcRenderer.invoke('imagegen:style-thumbs'),
  listLoras: () => ipcRenderer.invoke('imagegen:list-loras'),
  revealLoras: () => ipcRenderer.invoke('imagegen:reveal-loras'),
  downloadLora: (url: string, filename: string) =>
    ipcRenderer.invoke('imagegen:download-lora', url, filename),
  onLoraProgress: (cb: (p: { filename: string; pct: number }) => void) => {
    const sub = (_event: unknown, p: { filename: string; pct: number }): void => cb(p)
    ipcRenderer.on('imagegen:lora-progress', sub)
    return unsubscribe('imagegen:lora-progress', sub)
  },
  deleteGeneratedImage: (p: string) => ipcRenderer.invoke('imagegen:delete', p),
  exportGeneratedImage: (srcPath: string, suggestedName?: string) =>
    ipcRenderer.invoke('imagegen:export', srcPath, suggestedName),
  onImageGenJobState: (
    cb: (state: import('../shared/image-generation-contract').ImageGenerationJobContract) => void
  ) => {
    const sub = (
      _event: unknown,
      state: import('../shared/image-generation-contract').ImageGenerationJobContract
    ): void => cb(state)
    ipcRenderer.on('imagegen:job-state', sub)
    return unsubscribe('imagegen:job-state', sub)
  },
  onImageGenConversationUpdated: (cb: (conversationId: string) => void) => {
    const sub = (_event: unknown, conversationId: string): void => cb(conversationId)
    ipcRenderer.on('imagegen:conversation-updated', sub)
    return unsubscribe('imagegen:conversation-updated', sub)
  },
  pickImageForGen: () => ipcRenderer.invoke('imagegen:pick-image'),
  keepInitImage: (sourcePath: string) =>
    ipcRenderer.invoke('imagegen:keep-init-image', sourcePath) as Promise<{
      id: string
      path: string
    } | null>,
  generateImage: (
    params: ImageGenerationRequestContract & {
      conversationId?: string
      projectId?: string | null
    }
  ) => ipcRenderer.invoke('imagegen:generate', params) as Promise<ImageGenerationResultContract>,

  videoGenStatus: () =>
    ipcRenderer.invoke('videogen:status') as Promise<{
      available: boolean
      models: string[]
      active: string | null
      reason?: string
      defaults?: Record<
        string,
        {
          width: number
          height: number
          frames: number
          fps: number
          steps: number
          guidance: number
        }
      >
    }>,
  listGeneratedVideos: (scope?: { conversationId?: string; projectId?: string | null }) =>
    ipcRenderer.invoke('videogen:list', scope) as Promise<
      Array<{
        path: string
        name: string
        mtime: number
        syncId?: string
        conversationId?: string
        projectId?: string | null
        durationSeconds?: number
      }>
    >,
  deleteGeneratedVideo: (videoPath: string) =>
    ipcRenderer.invoke('videogen:delete', videoPath) as Promise<boolean>,
  exportGeneratedVideo: (videoPath: string, name?: string) =>
    ipcRenderer.invoke('videogen:export', videoPath, name) as Promise<boolean>,

  // --- Projects + RAG (knowledge bases) + project chat ---
  listProjects: () => ipcRenderer.invoke('projects:list'),
  createProject: (p: {
    name: string
    description?: string
    systemPrompt?: string
    icon?: string
  }) => ipcRenderer.invoke('projects:create', p),
  updateProject: (id: string, patch: Record<string, unknown>) =>
    ipcRenderer.invoke('projects:update', id, patch),
  deleteProject: (id: string) =>
    ipcRenderer.invoke('projects:delete', id) as Promise<ProjectDeleteOutcome>,
  listProjectDocuments: (projectId: string) =>
    ipcRenderer.invoke('projects:list-documents', projectId),
  readProjectDocument: (projectId: string, documentId: string) =>
    ipcRenderer.invoke('projects:read-document', projectId, documentId) as Promise<{
      name: string
      kind: string
      path: string
      text: string
    } | null>,
  addProjectDocuments: (projectId: string) =>
    ipcRenderer.invoke('projects:add-documents', projectId),
  toggleProjectDocument: (docId: number, enabled: boolean) =>
    ipcRenderer.invoke('projects:toggle-document', docId, enabled),
  deleteProjectDocument: (docId: number) => ipcRenderer.invoke('projects:delete-document', docId),
  onProjectIndexProgress: (callback: (data: unknown) => void) => {
    const subscription = (_event: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('projects:index-progress', subscription)
    return unsubscribe('projects:index-progress', subscription)
  },
  onProjectDocumentsChanged: (callback: (data: { projectId: string }) => void) => {
    const subscription = (_event: unknown, data: { projectId: string }): void => callback(data)
    ipcRenderer.on('projects:documents-changed', subscription)
    return unsubscribe('projects:documents-changed', subscription)
  },
  // A knowledge-base file moving to or from a paired device. Only sync (pro) publishes these.
  listProjectDocumentTransfers: (projectId: string) =>
    ipcRenderer.invoke(PROJECT_DOCUMENT_TRANSFERS_SNAPSHOT, projectId) as Promise<
      ProjectDocumentTransfer[]
    >,
  dismissProjectDocumentTransfer: (key: string) =>
    ipcRenderer.invoke(PROJECT_DOCUMENT_TRANSFER_DISMISS, key) as Promise<void>,
  onProjectDocumentTransfer: (callback: (transfer: ProjectDocumentTransfer) => void) => {
    const subscription = (_event: unknown, transfer: ProjectDocumentTransfer): void =>
      callback(transfer)
    ipcRenderer.on(PROJECT_DOCUMENT_TRANSFER_EVENT, subscription)
    return unsubscribe(PROJECT_DOCUMENT_TRANSFER_EVENT, subscription)
  },

  // --- CRM: entity records (Entity -> App -> frames) + resolution/corrections ---
  crmListEntities: () => ipcRenderer.invoke('crm:list-entities'),
  crmEntityRecord: (entityId: number, opts?: { surface?: string; limit?: number }) =>
    ipcRenderer.invoke('crm:entity-record', entityId, opts),
  crmObservationFrames: (observationId: number) =>
    ipcRenderer.invoke('crm:observation-frames', observationId),
  searchFacets: (query: string) => ipcRenderer.invoke('search:facets', query),
  universalSearch: (
    query: string,
    opts?: {
      limit?: number
      semantic?: boolean
      sources?: string[]
      sort?: 'relevance' | 'recency' | 'match'
    }
  ) => ipcRenderer.invoke('search:universal', query, opts),
  searchStatus: () => ipcRenderer.invoke('search:status'),
  searchSources: () => ipcRenderer.invoke('search:sources'),
  searchReindex: () => ipcRenderer.invoke('search:reindex'),
  crmDayActivity: (startSec: number, endSec: number) =>
    ipcRenderer.invoke('crm:day-activity', startSec, endSec),
  crmAhead: (nowSec?: number) => ipcRenderer.invoke('crm:ahead', nowSec),
  crmCalendar: (startSec: number, endSec: number) =>
    ipcRenderer.invoke('crm:calendar', startSec, endSec),
  crmCalendarSources: () => ipcRenderer.invoke('crm:calendar-sources'),
  crmEventPrep: (title: string, attendees: string[], emails: string[] = []) =>
    ipcRenderer.invoke('crm:event-prep', title, attendees, emails),
  crmDayPlan: (nowSec?: number) => ipcRenderer.invoke('crm:day-plan', nowSec),
  crmDayPlanCached: (nowSec?: number) => ipcRenderer.invoke('crm:day-plan-cached', nowSec),
  crmProposeActions: (nowSec?: number) => ipcRenderer.invoke('crm:propose-actions', nowSec),
  crmRenameEntity: (id: number, name: string) => ipcRenderer.invoke('crm:rename-entity', id, name),
  crmRetypeEntity: (id: number, type: string) => ipcRenderer.invoke('crm:retype-entity', id, type),
  crmAddAlias: (id: number, kind: string, value: string) =>
    ipcRenderer.invoke('crm:add-alias', id, kind, value),
  crmRemoveAlias: (aliasId: number) => ipcRenderer.invoke('crm:remove-alias', aliasId),
  crmSetEntityPhoto: (id: number) => ipcRenderer.invoke('crm:set-entity-photo', id),
  crmClearEntityPhoto: (id: number) => ipcRenderer.invoke('crm:clear-entity-photo', id),
  crmMergeEntities: (keepId: number, mergeId: number) =>
    ipcRenderer.invoke('crm:merge-entities', keepId, mergeId),
  crmSplitObservations: (observationIds: number[], toName: string, toType?: string) =>
    ipcRenderer.invoke('crm:split-observations', observationIds, toName, toType),
  crmMergeSuggestions: () => ipcRenderer.invoke('crm:merge-suggestions'),
  crmDismissSuggestion: (id: number) => ipcRenderer.invoke('crm:dismiss-suggestion', id),
  crmSetParent: (childId: number, parentId: number | null) =>
    ipcRenderer.invoke('crm:set-parent', childId, parentId),
  crmSetHidden: (id: number, hidden: boolean) => ipcRenderer.invoke('crm:set-hidden', id, hidden),
  crmUnlinkObservation: (obsId: number, entityId: number) =>
    ipcRenderer.invoke('crm:unlink-observation', obsId, entityId),
  crmReassignObservation: (obsId: number, fromEntityId: number, toName: string, toType?: string) =>
    ipcRenderer.invoke('crm:reassign-observation', obsId, fromEntityId, toName, toType),
  crmDeleteObservation: (obsId: number) => ipcRenderer.invoke('crm:delete-observation', obsId),
  onCrmChanged: (callback: () => void) => {
    const sub = (): void => callback()
    ipcRenderer.on('crm:changed', sub)
    return unsubscribe('crm:changed', sub)
  },
  crmChildren: (parentId: number) => ipcRenderer.invoke('crm:children', parentId),
  crmOrganize: () => ipcRenderer.invoke('crm:organize'),
  crmSummarizeEntity: (id: number) => ipcRenderer.invoke('crm:summarize-entity', id),
  crmDayJournal: (startSec: number, endSec: number) =>
    ipcRenderer.invoke('crm:day-journal', startSec, endSec),
  crmDayJournalCached: (startSec: number) => ipcRenderer.invoke('crm:day-journal-cached', startSec),
  crmDayJournalsElsewhere: (startSec: number) =>
    ipcRenderer.invoke('crm:day-journals-elsewhere', startSec),
  crmDayJournalSentences: (startSec: number, endSec: number) =>
    ipcRenderer.invoke('crm:day-journal-sentences', startSec, endSec),
  crmReplayFrames: (startSec: number, endSec: number) =>
    ipcRenderer.invoke('crm:replay-frames', startSec, endSec),
  crmReplaySaveFrameEdit: (imagePath: string, caption: string, tags: string[]) =>
    ipcRenderer.invoke('crm:replay-save-frame-edit', imagePath, caption, tags),
  crmReplayReprocessFrame: (imagePath: string) =>
    ipcRenderer.invoke('crm:replay-reprocess-frame', imagePath),
  crmReplayThreads: (startSec: number, endSec: number) =>
    ipcRenderer.invoke('crm:replay-threads', startSec, endSec),
  crmReplayEntityDay: (entityId: number, startSec: number, endSec: number) =>
    ipcRenderer.invoke('crm:replay-entity-day', entityId, startSec, endSec),
  crmReplayDefaultDay: () => ipcRenderer.invoke('crm:replay-default-day'),
  crmMeetingFrames: (meetingId: number) => ipcRenderer.invoke('crm:meeting-frames', meetingId),
  crmDayReflection: (startSec: number, endSec: number) =>
    ipcRenderer.invoke('crm:day-reflection', startSec, endSec),
  crmWeekReflection: (anchorDayStartSec: number) =>
    ipcRenderer.invoke('crm:week-reflection', anchorDayStartSec),
  crmListActions: () => ipcRenderer.invoke('crm:list-actions'),
  crmSetActionStatus: (id: number, status: 'open' | 'done' | 'dismissed') =>
    ipcRenderer.invoke('crm:set-action-status', id, status),
  crmAddTodo: (text: string) => ipcRenderer.invoke('crm:add-todo', text),

  // Identity
  idGet: () => ipcRenderer.invoke('id:get'),
  idSet: (id: { name?: string; email?: string; emails?: string[]; aliases?: string[] }) =>
    ipcRenderer.invoke('id:set', id),
  idDetect: () => ipcRenderer.invoke('id:detect'),
  idTrail: () => ipcRenderer.invoke('id:trail'),

  // Secrets (values never returned to renderer — only key names)
  webSearchState: () => ipcRenderer.invoke('web-search:state'),
  webSearchSave: (value: unknown) => ipcRenderer.invoke('web-search:save', value),
  webSearchSetKey: (provider: string, key: string) =>
    ipcRenderer.invoke('web-search:set-key', provider, key),
  webSearchRemoveKey: (provider: string) => ipcRenderer.invoke('web-search:remove-key', provider),
  webSearchTest: (value: unknown) => ipcRenderer.invoke('web-search:test', value),
  secretsAvailable: () => ipcRenderer.invoke('secrets:available'),
  secretsSet: (key: string, value: string) => ipcRenderer.invoke('secrets:set', key, value),
  secretsDelete: (key: string) => ipcRenderer.invoke('secrets:delete', key),
  secretsListKeys: () => ipcRenderer.invoke('secrets:list-keys'),

  // Approvals (the act-pillar spine)
  approvalsList: (status?: string) => ipcRenderer.invoke('approvals:list', status),
  approvalsProvenance: (id: number) => ipcRenderer.invoke('approvals:provenance', id),
  approvalsExecutionChat: (id: number) => ipcRenderer.invoke('approvals:execution-chat', id),
  approvalsApprove: (id: number) => ipcRenderer.invoke('approvals:approve', id),
  approvalsReject: (id: number, reason?: string) =>
    ipcRenderer.invoke('approvals:reject', id, reason),
  // A notice, not a request, and Pro's alone: Pro registers the handler only while Pro runs. Without
  // Pro it is not sent at all, so main never logs "No handler registered for 'capture:self-view'".
  reportSelfView: (view: string) =>
    liveProEntitled
      ? ipcRenderer.invoke('capture:self-view', view).catch(() => undefined)
      : Promise.resolve(undefined),
  secretaryPrefsGet: () => ipcRenderer.invoke('secretary:prefs:get'),
  secretaryPrefsSet: (doc: string) => ipcRenderer.invoke('secretary:prefs:set', doc),
  secretaryPrefsDistill: () => ipcRenderer.invoke('secretary:prefs:distill'),
  approvalsAudit: (limit?: number) => ipcRenderer.invoke('approvals:audit', limit),

  // MCP connectors
  mcpList: () => ipcRenderer.invoke('mcp:list'),
  mcpAdd: (c: {
    name: string
    transport: 'stdio' | 'http'
    command?: string
    args?: string[]
    envKeys?: string[]
    url?: string
    liveOnly?: boolean
  }) => ipcRenderer.invoke('mcp:add', c),
  mcpSetEnabled: (id: number, enabled: boolean) =>
    ipcRenderer.invoke('mcp:set-enabled', id, enabled),
  mcpUpdate: (
    id: number,
    changes: { name?: string; url?: string; command?: string; args?: string[] }
  ) => ipcRenderer.invoke('mcp:update', id, changes),
  mcpRemove: (id: number) => ipcRenderer.invoke('mcp:remove', id),
  mcpCancel: (id: number) => ipcRenderer.invoke('mcp:cancel', id),
  mcpTest: (id: number) => ipcRenderer.invoke('mcp:test', id),
  mcpSetSecrets: (id: number, values: Record<string, string>) =>
    ipcRenderer.invoke('mcp:set-secrets', id, values),
  mcpSetApiKey: (id: number, key: { header: string; value: string } | null) =>
    ipcRenderer.invoke('mcp:set-api-key', id, key),
  mcpIngest: (id: number, query?: string) => ipcRenderer.invoke('mcp:ingest', id, query),
  mcpItems: (surface: string) => ipcRenderer.invoke('mcp:items', surface),

  // Meeting recorder (screen video + system audio + mic → local transcript)
  meetingSave: (audio: Uint8Array, meta: { startedAt: number; endedAt: number; ext?: string }) =>
    ipcRenderer.invoke('meeting:save', audio, meta),
  // Native recorder — main process captures everything via the Swift binary.
  // Commands only — the main-process MeetingController owns the lifecycle.
  meetingStart: (platform?: string) => ipcRenderer.invoke('meeting:start', platform),
  meetingStop: () => ipcRenderer.invoke('meeting:stop'),
  meetingKeepAlive: () => ipcRenderer.invoke('meeting:keep-alive'),
  meetingGetState: () => ipcRenderer.invoke('meeting:get-state'),
  meetingList: () => ipcRenderer.invoke('meeting:list'),
  meetingDelete: (id: number) => ipcRenderer.invoke('meeting:delete', id),
  meetingRetranscribe: (id: number) => ipcRenderer.invoke('meeting:retranscribe', id),
  // Poll the main-owned re-transcribe status so the Meetings screen re-derives in-flight
  // progress on mount (survives navigating away mid-run).
  meetingRetranscribeStatus: () => ipcRenderer.invoke('meeting:retranscribe-status'),
  meetingExport: (id: number, unit: 'transcript' | 'audio' | 'video') =>
    ipcRenderer.invoke('meeting:export', id, unit),
  meetingActivity: (id: number) => ipcRenderer.invoke('meeting:activity', id),
  meetingGetAutostop: () => ipcRenderer.invoke('meeting:get-autostop'),
  meetingSetAutostop: (on: boolean) => ipcRenderer.invoke('meeting:set-autostop', on),
  meetingPlayablePath: (p: string) => ipcRenderer.invoke('meeting:playable-path', p),
  // The controller broadcasts its full state here; the renderer just reflects it.
  onMeetingState: (cb: (s: unknown) => void) => {
    const sub = (_e: unknown, s: unknown): void => cb(s)
    ipcRenderer.on('meeting:state', sub)
    return unsubscribe('meeting:state', sub)
  },
  // Main-driven view navigation (used by the tray to jump to a screen).
  /** Back or Forward from the app menu (Cmd+[ / Cmd+], Ctrl on Windows and Linux). */
  onHistoryNavigate: (cb: (direction: 'back' | 'forward') => void) => {
    const sub = (_event: unknown, direction: 'back' | 'forward'): void => cb(direction)
    ipcRenderer.on('navigate:history', sub)
    return unsubscribe('navigate:history', sub)
  },
  onNavigate: (cb: (view: string) => void) => {
    const sub = (_e: unknown, view: string): void => cb(view)
    ipcRenderer.on('navigate', sub)
    return unsubscribe('navigate', sub)
  }
}

export type OffGridAPI = typeof offGridApi

// Keep the privileged Pro passthrough closed as soon as main publishes an
// entitlement loss. The renderer also subscribes for navigation and display.
ipcRenderer.on('license:changed', (_event, info: unknown) => {
  if (!info || typeof info !== 'object' || !('isPro' in info)) return
  liveProEntitled = (info as { isPro: unknown }).isPro === true
  offGridApi.isPro = liveProEntitled
})

try {
  contextBridge.exposeInMainWorld('api', offGridApi)
  console.log('API Exposed successfully')
} catch (e) {
  console.error('Failed to expose API:', e)
}
