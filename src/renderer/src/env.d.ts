/// <reference types="vite/client" />

type UserProfile = import('../../shared/ipc-contracts').UserProfileContract

interface ProLicenseInfo {
  isPro: boolean
  tier: 'lifetime' | 'monthly' | 'annual' | 'subscription' | null
  expiry: string | null
  verifiedAt: number
  /** Pro is off because another device removed this one: its name, or '' when not known. */
  removedBy?: string
}

type OffGridPermissionStatus = import('../../shared/ipc-contracts').PermissionStatusContract

type RagConversation = import('../../shared/ipc-contracts').RagConversationContract

type RagMessage = import('../../shared/ipc-contracts').RagMessageContract
type RagChatResult = import('../../shared/ipc-contracts').RagChatResultContract

interface AppSettings {
  memoryStrictness?: 'lenient' | 'balanced' | 'strict'
  entityStrictness?: 'lenient' | 'balanced' | 'strict'
  [key: string]: unknown
}

interface ChatSessionRecord {
  session_id: string
  last_activity: string
  entity_count: number
  summary: string | null
}

interface SessionEntityRecord {
  id: number
  name: string
  type: string
  summary: string | null
  updated_at: string
}

type ArtifactKind = import('../../shared/ipc-contracts').ArtifactKindContract

type ProcessedUpload = {
  name: string
  kind: 'text' | 'pdf' | 'docx' | 'image' | 'audio' | 'video'
  text: string
  path?: string
  /** Content hash: the document's identity in the conversation's document index. */
  documentId?: string
  pages?: number
}

type DocumentProgressEvent = {
  id: string
  name: string
  phase: 'reading' | 'ocr' | 'indexing' | 'ready' | 'failed'
  done: number
  total: number
  pageCount: number
  error?: string
}

type ChatDocumentRow = {
  id: string
  name: string
  kind: string
  path: string | null
  pageCount: number
  state: 'reading' | 'indexing' | 'ready' | 'failed'
  unreadablePages: number
  error: string | null
  excluded: boolean
  progress: DocumentProgressEvent | null
}

interface RendererAPIOverrides {
  // Open-core bridge
  isPro?: boolean
  proEntitlementBootstrapEnabled?: boolean
  /** Opens the browser extension's store page for this computer's default browser. */
  getExtension?: () => Promise<void>
  // Host OS (process.platform), bridged at preload time. Used by lib/device.ts
  // to name the machine ('Mac' on darwin, else 'device').
  platform?: string
  /** Files and terminal: folders, permission mode, inline answers, Stop and Undo. */
  workspace?: {
    getSettings: () => Promise<import('@offgrid/workspace').WorkspaceSettings>
    /** Only the settings that changed; main merges them onto what is saved. */
    setSettings: (
      patch: Partial<import('@offgrid/workspace').WorkspaceSettings>
    ) => Promise<import('@offgrid/workspace').WorkspaceSettings>
    /** Add to or take from a settings list, merged in main against what is saved. */
    editList: (
      key: 'blocked' | 'commandRules' | 'fileRules',
      op: 'add' | 'remove',
      value: unknown
    ) => Promise<import('@offgrid/workspace').WorkspaceSettings>
    setAllowAll: (
      conversationId: string,
      on: boolean
    ) => Promise<import('@offgrid/workspace').WorkspaceSettings>
    sandboxStatus: () => Promise<{
      kind: 'seatbelt' | 'bubblewrap' | 'none'
      available: boolean
      detail: string
    }>
    addFolder: (
      conversationId?: string
    ) => Promise<import('@offgrid/workspace').WorkspaceSettings | null>
    grantFolder: (
      folder: string,
      conversationId?: string
    ) => Promise<import('@offgrid/workspace').WorkspaceSettings>
    revokeFolder: (
      folder: string,
      conversationId?: string
    ) => Promise<import('@offgrid/workspace').WorkspaceSettings>
    answer: (
      id: string,
      answer: import('../../shared/workspace-contract').WorkspaceAnswer
    ) => Promise<boolean>
    stopRun: (runId: string) => Promise<boolean>
    undo: (changeId: string) => Promise<{ ok: boolean; detail?: string }>
    onSettingsChanged: (
      cb: (settings: import('@offgrid/workspace').WorkspaceSettings) => void
    ) => () => void
  }
  /** Approval UX v2: the inline gate card + outcome/undo feed. */
  actions?: {
    resolveGate: (actionId: string, decision: unknown) => Promise<boolean>
    undo: (record: unknown) => Promise<{ ok: boolean; detail?: string }>
    onGatePending: (cb: (request: unknown) => void) => () => void
    onOutcome: (cb: (outcome: unknown) => void) => () => void
  }
  tasks?: {
    list: (limit?: number) => Promise<
      Array<{
        taskId: string
        journeyId?: string
        modelId?: string
        modelName?: string
        kind: 'web_use' | 'computer_use'
        title: string
        status: 'running' | 'paused' | 'waiting' | 'reconnecting' | 'done' | 'failed' | 'stopped'
        summary?: string
        steps: string[]
        startedAt: number
        finishedAt?: number
        updatedAt: number
        executionDeviceId?: string
        executionDeviceName?: string
        phase?: import('./lib/task-session-store').ComputerUsePhase
        currentStep?: number
        currentAction?: string
        currentReasoning?: string
        reasoningLive?: boolean
        lastUrl?: string
        lastTitle?: string
        screenshotPath?: string
        screenshotDeviceId?: string
        stepDetails?: import('./lib/task-session-store').ComputerUseStepDetail[]
      }>
    >
    remove?: (taskIds: string[]) => Promise<string[]>
    retryAvailability: (taskId: string) => Promise<{
      available: boolean
      reason?: string
      executionDeviceId?: string
      executionDeviceName?: string
      phases?: ReadonlyArray<{ index: number; title: string }>
      activePhaseIndex?: number
    }>
    retry: (
      taskId: string,
      phaseIndex?: number
    ) => Promise<{
      available: boolean
      reason?: string
      taskId?: string
      journeyId?: string
      executionDeviceId?: string
      executionDeviceName?: string
    }>
    guideAvailability: (taskId: string) => Promise<{ available: boolean; reason?: string }>
    guideTask: (
      taskId: string,
      input: import('../../shared/task-guidance').TaskGuideInput
    ) => Promise<{ available: boolean; accepted?: boolean; reason?: string }>
    onChanged: (cb: (task: import('./lib/task-session-store').TaskSession) => void) => () => void
    onRemoved?: (cb: (taskIds: string[]) => void) => () => void
  }
  browser?: {
    /** Report where one surface can host the live page. Main paints the highest-priority owner. */
    setRegion: (
      owner: 'docked' | 'floating',
      rect: { x: number; y: number; width: number; height: number } | null
    ) => void
    newTab: (journeyId?: string) => Promise<{ sessionId: string }>
    openUrl: (url: string, journeyId?: string) => Promise<{ sessionId: string } | null>
    getSessions: () => Promise<{
      activeSessionId: string | null
      sessions: Array<{
        sessionId: string
        historyId?: string
        kind: 'manual' | 'task'
        journeyId?: string
        parentSessionId?: string
        taskId?: string
        status: import('../../shared/browser-session').BrowserTaskStatus | 'open'
        url: string
        title: string
        canGoBack: boolean
        canGoForward: boolean
        isLoading: boolean
        faviconUrl?: string
        audible?: boolean
        muted?: boolean
        bookmarked?: boolean
        profileId?: string
      }>
    }>
    activateSession: (sessionId: string) => Promise<boolean>
    closeSession: (sessionId: string) => Promise<boolean>
    control: (
      action: import('../../shared/browser-session').BrowserControl,
      sessionId?: string
    ) => Promise<boolean>
    navigate: (address: string, sessionId?: string) => Promise<{ ok: boolean; detail?: string }>
    reopen: (taskId?: string) => Promise<boolean>
    listManualHistory: () => Promise<
      Array<{ historyId: string; title: string; url: string; updatedAt: number }>
    >
    reopenManual: (historyId: string) => Promise<{ sessionId: string } | null>
    reopenClosedTab: () => Promise<{ sessionId: string } | null>
    searchHistory: (
      query: string,
      before?: number
    ) => Promise<import('../../shared/browser-library').BrowserVisit[]>
    removeHistory: (visitId: number) => Promise<void>
    clearHistory: (since?: number) => Promise<void>
    listBookmarks: () => Promise<import('../../shared/browser-library').BrowserBookmark[]>
    toggleBookmark: (sessionId?: string) => Promise<boolean>
    removeBookmark: (bookmarkId: string) => Promise<void>
    renameBookmark: (bookmarkId: string, title: string) => Promise<void>
    listDownloads: () => Promise<import('../../shared/browser-library').BrowserDownload[]>
    downloadAction: (
      downloadId: string,
      action: 'cancel' | 'pause' | 'resume' | 'open' | 'show' | 'clear'
    ) => Promise<boolean>
    find: (sessionId: string, query: string, forward?: boolean, findNext?: boolean) => Promise<void>
    stopFind: (sessionId: string) => Promise<void>
    vaultState: (
      sessionId?: string
    ) => Promise<import('../../shared/browser-library').BrowserVaultState>
    fillLogin: (
      sessionId: string,
      uuid: string
    ) => Promise<import('../../shared/browser-library').BrowserFillOutcome>
    sandboxProfiles: () => Promise<{ id: string; label: string; category: string }[]>
    openSandboxProfile: (profileId: string) => Promise<{ sessionId: string } | null>
    importSources: () => Promise<import('../../shared/browser-library').BrowserImportSource[]>
    importSites: (
      sourceId: string,
      profileDir: string
    ) => Promise<import('../../shared/browser-library').BrowserImportSite[]>
    importSignIns: (
      request: import('../../shared/browser-library').BrowserImportRequest
    ) => Promise<import('../../shared/browser-library').BrowserImportResult>
    onDownloadsState: (
      cb: (downloads: import('../../shared/browser-library').BrowserDownload[]) => void
    ) => () => void
    onBookmarksChanged: (
      cb: (bookmarks: import('../../shared/browser-library').BrowserBookmark[]) => void
    ) => () => void
    onFindResult: (
      cb: (result: import('../../shared/browser-library').BrowserFindResult) => void
    ) => () => void
    onCommand: (
      cb: (event: {
        sessionId: string
        command: import('../../shared/browser-library').BrowserChromeCommand
      }) => void
    ) => () => void
    onSessionsState: (cb: (state: unknown) => void) => () => void
    onNavigationState: (cb: (state: unknown) => void) => () => void
    onStep: (cb: (step: unknown) => void) => () => void
    onTaskState: (cb: (state: unknown) => void) => () => void
  }
  vision?: {
    control: (
      command: 'stop' | 'pause' | 'takeover' | 'resume',
      taskId?: string
    ) => Promise<boolean>
    showSupervisor: () => Promise<boolean>
    dismissSupervisor: () => Promise<boolean>
    setSupervisorExpanded: (expanded: boolean) => Promise<boolean>
    getCurrent: () => Promise<{ state: unknown; steps: string[] } | null>
    onStep: (cb: (step: unknown) => void) => () => void
    onTaskState: (cb: (state: unknown) => void) => () => void
    onNotice: (cb: (notice: unknown) => void) => () => void
  }
  proInvoke?: (channel: string, ...args: unknown[]) => Promise<unknown>
  proOn?: (channel: string, cb: (...a: unknown[]) => void) => () => void
  proOff?: (channel: string) => void
  /** Web Use or Computer Use settings changed, here or from a paired browser. */
  onTaskSettingsChanged?: (
    callback: (change: { key: string; value: unknown }) => void
  ) => () => void

  // Keygen licensing (activation + status for the upgrade/settings UI)
  license?: {
    status: () => Promise<ProLicenseInfo>
    activate: (key: string) => Promise<import('@offgrid/sync').PersonalMeshActivationResult>
    listDevices: () => Promise<
      Array<{
        id: string
        fingerprint: string
        platform: string | null
        name: string | null
        lastSeen: string | null
      }>
    >
    deactivate: (machineId: string) => Promise<boolean>
    resetCurrentDevice: () => Promise<boolean>
    clear: () => Promise<void>
    payUrl: () => Promise<string>
    openPay: () => Promise<void>
    relaunch: () => Promise<void>
    onChanged: (cb: (info: ProLicenseInfo) => void) => () => void
  }
  extractMemory: (text: string) => Promise<{ summary: string; entities: string[]; topic: string }>

  getChatSessions: () => Promise<ChatSessionRecord[]>
  getMemoriesForSession: (sessionId: string) => Promise<unknown[]>
  getEntitiesForSession: (sessionId: string) => Promise<SessionEntityRecord[]>
  summarizeSession: (sessionId: string) => Promise<string>
  deleteSession: (sessionId: string) => Promise<boolean>

  // RAG Chat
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
  ) => Promise<RagChatResult>
  onRagStream: (
    callback: (data: {
      streamId: string
      type:
        'content' | 'reasoning' | 'step' | 'tool_result' | 'image_request' | 'workspace' | 'done'
      text?: string
      step?: unknown
      call?: { name: string; result: string; status: 'completed' | 'failed' | 'pending' }
      request?: { prompt: string; enhancePrompt?: boolean }
      workspace?: import('../../shared/workspace-contract').WorkspaceLive
      /** With 'done': the app's quit ended the reply before its first word. */
      stopped?: boolean
    }) => void
  ) => () => void
  getActiveRagStreams?: () => Promise<
    import('../../shared/ipc-contracts').ActiveChatStreamContract[]
  >
  cancelRag: (streamId: string) => void

  // RAG Conversations
  createRagConversation: (
    id: string,
    title?: string,
    projectId?: string | null,
    surface?: 'chat' | 'god'
  ) => Promise<string>
  getRagConversations: (
    projectId?: string | null,
    page?: { limit?: number; updatedBefore?: string },
    /** 'chat' leaves out God's conversations; 'god' lists only them. */
    surface?: 'chat' | 'god'
  ) => Promise<RagConversation[]>
  onRagConversationsChanged?: (
    callback: (data: { conversationId: string; projectId: string | null }) => void
  ) => () => void
  setRagConversationProject: (id: string, projectId: string | null) => Promise<boolean>
  getRagConversation: (id: string) => Promise<RagConversation | null>
  getRagMessages: (conversationId: string) => Promise<RagMessage[]>
  addRagMessage: (
    conversationId: string,
    role: 'user' | 'assistant',
    content: string,
    context?: unknown,
    /** keepShownVersion: a failed retry is kept as a version; the answer it retried stays shown. */
    placement?: { keepShownVersion?: boolean }
  ) => Promise<{ id: number; uuid: string }>
  updateRagMessage: (
    conversationId: string,
    messageId: string,
    content: string,
    context?: unknown
  ) => Promise<boolean>
  truncateRagMessages: (conversationId: string, keepCount: number) => Promise<number>
  /** The next answer saved in this chat is a new version of answer `ofUuid` (a retry). */
  prepareAnswerVersion: (conversationId: string, ofUuid: string) => Promise<boolean>
  /** Save a new version of message `ofUuid` (an edited question) beside it. */
  addRagMessageVersion: (
    conversationId: string,
    ofUuid: string,
    role: 'user' | 'assistant',
    content: string,
    context?: unknown
  ) => Promise<{ id: number; uuid: string } | null>
  /** Show the version `direction` steps from shown message `uuid`. */
  selectRagMessageVersion: (
    conversationId: string,
    uuid: string,
    direction: number
  ) => Promise<boolean>
  updateRagConversationTitle: (id: string, title: string) => Promise<RagConversation>
  deleteRagConversation: (id: string) => Promise<void>

  // App Settings
  getSettings: () => Promise<AppSettings>
  saveSetting: (key: string, value: unknown) => Promise<void>
  consoleEnroll: (
    url: string,
    token: string
  ) => Promise<{ enrolled: boolean; deviceId?: string; error?: string }>
  consoleStatus: () => Promise<{
    enrolled: boolean
    url: string
    deviceId: string
    lastSync: number
    policyVersion: number | null
    killed: boolean
    queued: number
  }>
  consoleSyncNow: () => Promise<{
    enrolled: boolean
    policyVersion: number | null
    lastSync: number
  }>
  consoleDisconnect: () => Promise<boolean>

  deleteEntity: (entityId: number) => Promise<boolean>

  // Artifacts library
  saveArtifact: (a: {
    kind: ArtifactKind
    code: string
    title?: string
    conversationId?: string
    projectId?: string | null
  }) => Promise<{
    id: string
    kind: ArtifactKind
    code: string
    title: string
    created: number
  }>
  listArtifacts: (scope?: { conversationId?: string; projectId?: string | null }) => Promise<
    {
      id: string
      kind: ArtifactKind
      code: string
      title: string
      created: number
      conversationId?: string
      projectId?: string | null
    }[]
  >
  deleteArtifact: (id: string) => Promise<boolean>
  processFile: (bytes: ArrayBuffer, name: string) => Promise<ProcessedUpload>
  processFilePath: (filePath: string, name: string) => Promise<ProcessedUpload>
  documents: {
    list: (conversationId: string) => Promise<ChatDocumentRow[]>
    setExcluded: (conversationId: string, documentId: string, excluded: boolean) => Promise<boolean>
    onProgress: (callback: (progress: DocumentProgressEvent) => void) => () => void
  }

  // Skills
  listSkills: () => Promise<{ name: string; description: string }[]>
  getSkill: (name: string) => Promise<{
    name: string
    description: string
    instructions: string
    trigger?:
      | { kind: 'schedule'; at: string }
      | { kind: 'keyword'; keywords: string[] }
      | { kind: 'event'; on: 'calendar' | 'approval' }
    action?: string
    connectors?: boolean
  } | null>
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
  }) => Promise<{ name: string; description: string; instructions: string }>
  deleteSkill: (name: string) => Promise<boolean>
  skillsDir: () => Promise<string>

  // User Profile
  getUserProfile: () => Promise<UserProfile | null>
  saveUserProfile: (profile: UserProfile) => Promise<boolean>

  // Events
  onNewAction: (
    callback: (data: {
      actionId: number
      text: string
      due: string | null
      entityName: string | null
      sourceApp: string
    }) => void
  ) => () => void
  onUpdateDownloaded: (callback: (data: { version: string }) => void) => () => void
  getStagedUpdateVersion: () => Promise<string | null>
  installUpdate: () => Promise<void>

  // Permission APIs
  getPermissionStatus: () => Promise<OffGridPermissionStatus>
  requestAccessibilityPermission: () => Promise<boolean>
  requestScreenRecordingPermission: () => Promise<boolean>
  openAccessibilitySettings: () => Promise<boolean>
  openScreenRecordingSettings: () => Promise<boolean>
  relaunchForPermissions: () => Promise<boolean>
  openMicrophoneSettings: () => Promise<boolean>
  /** In a strict snap, the `snap connect` command a disconnected plug needs; null otherwise. */
  snapPlugFix: (plug: 'audio-record' | 'camera') => Promise<string | null>
  openLocalNetworkSettings: () => Promise<boolean>
  openFilesAndFoldersSettings: () => Promise<boolean>
}

type IElectronAPI = Omit<import('../../preload').OffGridAPI, keyof RendererAPIOverrides> &
  RendererAPIOverrides

interface Window {
  api: IElectronAPI
}
