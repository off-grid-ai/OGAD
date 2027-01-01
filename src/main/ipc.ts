import { ANALYTICS_SETTING_KEYS, isAnalyticsSettingKey } from '../shared/analytics'
import { analytics, countInteraction, reportModelSelected, track } from './analytics'
import { chips } from './chips'
import { settingsChanged } from './settings-version'
import { onChatModelChanged } from './chat-model-changes'
import { applySpellcheck, SPELLCHECK_SETTING_KEY } from './spellcheck'
import { storageDownloadsActive } from './model-storage-guard'
import { moveModelStorage } from './model-storage-move'
import { ipcMain, BrowserWindow, app, clipboard } from 'electron'
import { productAction } from '@offgrid/features'
import { defaultBrowserTarget } from './accessibility/ax-host'
import { listBridgeBrowsers, removeBridgeBrowser } from './extension-bridge/bridge-electron'
import { setupAIRequestLogIPC } from './ai-request-log-ipc'
import { modelDisplayName } from '@offgrid/models'
import { withAIRequestPurpose } from './ai-request-log'
import { setupChatNextActionIpc } from './chat-next-action'
import { setupGuideAskIpc, setupGuideEmbedIpc } from './guide-ask'
import { setupArtifactPreviewIpc } from './artifact-preview-ipc'
import {
  getDB,
  getChatSessions,
  upsertChatSummary,
  getMemoriesForSession,
  getEntitiesForSession,
  getUserProfile,
  saveUserProfile,
  UserProfile,
  createRagConversation,
  getRagConversations,
  getRagConversation,
  deleteRagConversation,
  addRagMessage,
  getRagMessages,
  updateRagConversationTitle,
  searchRagConversationIds,
  getSettings,
  hasSavedChats,
  saveSetting,
  getSetting
} from './database'
import { deleteEntityById } from './entity-domain'
import { setComputerUseSettings } from './computer-use-settings'
import { COMPUTER_USE_SETTINGS_KEY } from '../shared/computer-use-settings'
import { setWebUseSettings } from './web-use-settings'
import { registerWebSearchIpc } from './web-search-settings'
import { registerFasterAnswersIpc } from './faster-answers'
import { WEB_USE_SETTINGS_KEY } from '../shared/web-use-settings'
import { GATEWAY_ON_NETWORK_SETTING } from '../shared/ports'
import {
  getResidency,
  setResidencyMode,
  type Modality,
  type ResidencyMode
} from './runtime-residency'
import { getBackendPreferences, setBackendPreference } from './backend-preferences'
import type { BackendModality, BackendPreference } from '../shared/backend-preferences'
import {
  requestAccessibilityPermission,
  requestScreenRecordingPermission,
  openAccessibilitySettings,
  openScreenRecordingSettings,
  openMicrophoneSettings,
  openLocalNetworkSettings,
  openFilesAndFoldersSettings
} from './permissions'
import { isSnapMediaPlug, snapPlugFix } from './snap-plugs'
import { nativeStepComponentId, setupSystemStatusIpc } from './system-status-ipc'
import { NATIVE_STEPS, nativeSteps } from './native-step-guard'
import { CACHE_CLEANUP_CHANNEL } from '../shared/ipc-contracts'
import { toResponseGenerationResult, type ResponseGenerationResult } from './llm/response-result'
import { getAllPromptDefs } from './prompts'
import { getPrompt, getPromptTemplate, resetPrompt } from './prompt-store'
import { setupTtsIpc } from './tts-ipc'
import { setupVoiceTranscriptionIpc } from './voice-transcription-ipc'
import { requestApplicationRelaunch } from './shutdown'
import { performancePack, performancePackStatus } from './performance-pack'
import { engineUpdater } from './engine-updates-service'
import { addMlxEngine, mlxEngineStatus } from './model-server/mlx-engine'
import { notifyRagConversationChanged } from './rag-conversation-events'
import { keepTaskResultsLast } from './tasks/task-result-chat'
// import { llm } from './llm'; // Moved to dynamic import to support ESM

// Generate the answer for a rag:chat turn. When a streamId + sender are present,
// stream tokens/reasoning to the renderer over the 'rag:stream' channel as they
// arrive (inline chain-of-thought); otherwise fall back to a single blocking call.
// Active streaming turns, keyed by streamId, so a renderer 'rag:cancel' can abort
// an in-flight generation and keep whatever was produced so far.
import {
  activeChatStreamSnapshots,
  beginChatImageStream,
  bindChatStream,
  continueChatStreamWithImage,
  continueChatStreamWithVideo,
  currentChatStreamMessageId,
  endChatStream,
  endChatStreamForConversation,
  noteChatStreamImageProgress,
  noteChatStreamDelta,
  resetChatStreamPartial,
  noteChatStreamToolCompleted,
  noteChatStreamToolStarted,
  takeChatStreamMessageId
} from './chat-stream-state'
import { runChatWithFallback } from './chat-fallback'

const streamControllers = new Map<string, AbortController>()

/** The app is quitting, so a reply saved from now on was cut short by that and not by the person. */
let cutShortByQuitting = false

/** What ends this reply when it is stopped. One that starts while the app quits is stopped at once. */
function replyController(streamId: string): AbortController {
  const controller = new AbortController()
  streamControllers.set(streamId, controller)
  if (cutShortByQuitting) controller.abort()
  return controller
}

/** Ends every reply being written or waiting its turn, as the app quits. Each keeps the words it has. */
export function stopEveryReply(): void {
  cutShortByQuitting = true
  for (const controller of streamControllers.values()) controller.abort()
}

/** A reply the quit ended before it had words of its own (`answered` is false) was stopped, as by the person: it has no
 *  answer, and it did not fail. */
const stoppedByQuitting = (signal: AbortSignal, answered: boolean): boolean =>
  cutShortByQuitting && signal.aborted && !answered

/** Says a streamed reply has ended. */
function endStreamedReply(
  sender: { send: (channel: string, payload: unknown) => void },
  streamId: string,
  signal: AbortSignal,
  answered: boolean
): void {
  endChatStream(streamId, signal.aborted ? 'discarded' : 'record_pending')
  const stopped = stoppedByQuitting(signal, answered)
  try {
    sender.send('rag:stream', { streamId, type: 'done', ...(stopped ? { stopped } : {}) })
  } catch {
    /* window gone */
  }
}

function deviceFallbackNotices(
  sender: { send: (channel: string, payload: unknown) => void } | undefined,
  streamId: string | undefined
): Pick<
  NonNullable<Parameters<typeof runChatWithFallback>[1]>,
  'onDeviceFallback' | 'onRestarting'
> {
  if (!sender || !streamId) return {}
  const send = (step: unknown): void => {
    try {
      sender.send('rag:stream', { streamId, type: 'step', step })
    } catch {
      /* window gone */
    }
  }
  return {
    onDeviceFallback: (message) => send({ kind: 'device_fallback', message }),
    onRestarting: (restarting) => {
      if (restarting) resetChatStreamPartial(streamId)
      send({ kind: restarting ? 'restarting_model' : 'waiting' })
    }
  }
}

async function streamAnswer(
  event: { sender?: { send: (channel: string, payload: unknown) => void } } | undefined,
  streamId: string | undefined,
  prompt: string,
  thinking: boolean = false,
  images: string[] = []
): Promise<ResponseGenerationResult> {
  const { llm } = await import('./llm')
  const { modalityQueue, CHAT_JOB } = await import('./modality-queue/queue')

  // No-renderer fallback still uses the same streaming transport with a no-op
  // observer, so finish metadata and the configured cap cannot diverge by caller.
  if (!streamId || !event?.sender) {
    // Interactive chat is foreground work - Tier 2, a peer of image gen. During
    // image gen the LLM is evicted so this waits anyway (consistent); background
    // screen-replay (Tier 3) defers to it. Chat runs ON the 'llm' engine, so it
    // evicts nothing (evicting 'llm' would evict itself). run()'s finally releases
    // the slot even if fn throws, so we let errors propagate from inside.
    return modalityQueue.run(CHAT_JOB, async () => {
      const { result, modelName } = await runChatWithFallback(
        () =>
          withAIRequestPurpose('chat', () =>
            llm.chatStream(prompt, images, () => {}, { thinking })
          ),
        deviceFallbackNotices(event?.sender, streamId)
      )
      const response = toResponseGenerationResult(result)
      return modelName ? { ...response, metrics: { ...response.metrics, modelName } } : response
    })
  }

  const sender = event.sender
  // Register the abort controller BEFORE queuing so a rag:cancel that arrives while
  // this turn is still WAITING in the queue is honored - the stream then starts with
  // an already-aborted signal (and resolves immediately) rather than running in full.
  const controller = replyController(streamId)
  let answered = false
  try {
    // Interactive streaming chat = Tier 2 (see above). Await the full stream inside
    // the run() callback so the queue slot is held for the whole generation; the
    // cancel path aborts via the controller registered above.
    return await modalityQueue.run(CHAT_JOB, async () => {
      const { result, modelName } = await runChatWithFallback(
        () =>
          withAIRequestPurpose('chat', () =>
            llm.chatStream(
              prompt,
              images,
              (text, kind) => {
                noteChatStreamDelta(streamId, text, kind)
                try {
                  sender.send('rag:stream', { streamId, type: kind, text })
                } catch {
                  /* window gone */
                }
              },
              { thinking, signal: controller.signal }
            )
          ),
        {
          signal: controller.signal,
          ...deviceFallbackNotices(sender, streamId),
          onModelChanged: (failed, next) => {
            resetChatStreamPartial(streamId)
            try {
              sender.send('rag:stream', {
                streamId,
                type: 'step',
                step: { kind: 'model_changed', failed, next }
              })
            } catch {
              /* window gone */
            }
          }
        }
      )
      const response = toResponseGenerationResult(result)
      answered = Boolean(response.answer.trim())
      return modelName ? { ...response, metrics: { ...response.metrics, modelName } } : response
    })
  } finally {
    streamControllers.delete(streamId)
    endStreamedReply(sender, streamId, controller.signal, answered)
  }
}

// A legacy chat session's summary (chat_summaries, searched as 'summary' records). The legacy
// memories and entity facts that used to be extracted alongside it are retired: nothing writes or
// reads them, and their rows stay until the user deletes their data. Live memory is screen moments,
// entities, to-dos, meetings and chats.
async function summarizeSession(sessionId: string): Promise<string | null> {
  const memories = getMemoriesForSession(sessionId)
  if (memories.length === 0) return null

  const conversationText = memories.map((m) => `[${m.role || 'unknown'}]: ${m.content}`).join('\n')
  const prompt = getPrompt('sessionSummary', { CONVERSATION_TEXT: conversationText })

  try {
    const { llm } = await import('./llm')
    const summary = await llm.chat(prompt, [], 120000, 2048)
    upsertChatSummary(sessionId, summary)
    return summary
  } catch (e) {
    console.error('Failed to summarize session:', e)
    throw e
  }
}

export function setupIPC(): void {
  performancePack.activate()
  performancePack.onChanged((status) => {
    BrowserWindow.getAllWindows().forEach((window) =>
      window.webContents.send('performance-pack:changed', status)
    )
  })
  performancePack.onInstalled(() => {
    // Voice and search load again onto the pack, and auto-managed settings move onto the CUDA engine.
    void (async () => {
      const [{ embeddings }, { ttsRuntime }] = await Promise.all([
        import('./embeddings'),
        import('./tts')
      ])
      chips.lookAgain()
      await Promise.all([embeddings.restart(), ttsRuntime.evict()])
    })().catch((error: unknown) => console.warn('[performance-pack] helper restart failed', error))
    void import('./best-settings')
      .then((m) => {
        m.forgetDetectedMachine()
        return m.ensureBestSettings()
      })
      .catch((error: unknown) => console.warn('[best-settings] CUDA refresh failed', error))
  })
  ipcMain.handle('performance-pack:status', performancePackStatus)
  ipcMain.handle('performance-pack:start', () => performancePack.start())
  ipcMain.handle('performance-pack:pause', () => performancePack.pause())
  // Engines published between releases install in the background unless the user turns it off.
  engineUpdater.onChanged((status) => {
    BrowserWindow.getAllWindows().forEach((window) =>
      window.webContents.send('engine-updates:changed', status)
    )
    // A newer llama.cpp for the gateway's kept models waits for the person to restart them.
    if (status.phase === 'up-to-date')
      void import('./model-server/keep-loaded').then((keepLoaded) => {
        if (!keepLoaded.keepLoadedEnginesChanged()) return
        BrowserWindow.getAllWindows().forEach((window) =>
          window.webContents.send('gateway:keep-loaded:engine-update')
        )
      })
  })
  ipcMain.handle('engine-updates:status', () => engineUpdater.status())
  ipcMain.handle('engine-updates:check', () => engineUpdater.check())
  ipcMain.handle('engine-updates:set-enabled', (_event, enabled: unknown) =>
    engineUpdater.setEnabled(enabled !== false)
  )
  ipcMain.handle('mlx-engine:status', () => mlxEngineStatus())
  ipcMain.handle('mlx-engine:install', () => addMlxEngine())
  engineUpdater.start()
  // Logged models are named with the desktop catalog and registries once models-manager is loaded.
  let nameModel: ((ref: string) => string | null) | null = null
  void import('./models-manager').then((models) => {
    nameModel = models.displayModelName
  })
  setupAIRequestLogIPC((ref) => nameModel?.(ref) ?? modelDisplayName(ref) ?? ref)
  setupChatNextActionIpc()
  setupGuideAskIpc()
  setupGuideEmbedIpc()
  setupVoiceTranscriptionIpc()
  getDB()
  setupTtsIpc()
  setupSystemStatusIpc(ipcMain, {
    publish: (health) =>
      BrowserWindow.getAllWindows().forEach((window) =>
        window.webContents.send('system:chat-health-changed', health)
      )
  })

  ipcMain.handle('llm:extract', async (_, text: string) => {
    try {
      const { llm } = await import('./llm')
      const response = await llm.chat(
        `Analyze the following text and extract a summary and key topics. Return JSON only with keys: summary, topic, entities. Text: "${text}"`
      )

      // Basic cleanup if the model returns markdown code blocks
      const cleanJson = response.replace(/```json\n?|\n?```/g, '').trim()

      return JSON.parse(cleanJson)
    } catch (e) {
      console.error('LLM Extraction failed:', e)
      // Fallback
      return {
        summary: `${text.slice(0, 50)}...`,
        topic: 'General (Fallback)',
        entities: []
      }
    }
  })

  // Cancel an in-flight streaming turn; chatStream resolves with the partial answer.
  ipcMain.handle('rag:active-streams', () => activeChatStreamSnapshots())
  ipcMain.on('rag:cancel', (_evt, streamId: string) => {
    streamControllers.get(streamId)?.abort()
  })

  // A plain on-device model turn: no memory retrieval and no routing. Memory, tools and artifacts
  // are the chat tools loop's (tools.ts); this channel is the direct call the preset setup form
  // uses to fill a field. The memory arguments of the old contract are accepted and ignored.
  ipcMain.handle(
    'rag:chat',
    async (
      event,
      query: string,
      _appName?: string,
      conversationHistory?: { role: string; content: string }[],
      _projectId?: string | null,
      conversationId?: string,
      _noMemory?: boolean,
      streamId?: string,
      thinking?: boolean,
      images?: string[]
    ) => {
      bindChatStream(streamId, conversationId, thinking ? 'thinking' : 'waiting')
      const history = (conversationHistory ?? [])
        .slice(-10)
        .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`)
        .join('\n')
      const prompt = [
        'You are Off Grid AI, a private, on-device assistant.',
        history ? `Conversation so far:\n${history}` : '',
        `User: ${query}`,
        'Assistant:'
      ]
        .filter(Boolean)
        .join('\n\n')
      const completion = await streamAnswer(event, streamId, prompt, thinking, images ?? [])
      return { ...completion, context: undefined }
    }
  )

  ipcMain.handle('db:get-chat-sessions', () => {
    return getChatSessions()
  })
  ipcMain.handle('db:get-memories-for-session', (_, sessionId: string) => {
    // Need to export this from database.ts first or import it
    return getMemoriesForSession(sessionId)
  })
  ipcMain.handle('db:get-entities-for-session', (_, sessionId: string) => {
    return getEntitiesForSession(sessionId)
  })

  ipcMain.handle('db:delete-session', (_, sessionId: string) => {
    const db = getDB()
    // Delete from new tables (messages will cascade due to foreign key)
    db.prepare('DELETE FROM conversations WHERE id = ?').run(sessionId)
    // Also delete from legacy tables for cleanup (retired memories stay deletable)
    db.prepare('DELETE FROM memories WHERE session_id = ?').run(sessionId)
    db.prepare('DELETE FROM chat_summaries WHERE session_id = ?').run(sessionId)
    console.log(`Deleted session: ${sessionId}`)
    return true
  })

  ipcMain.handle('llm:summarize-session', async (_, sessionId: string) => {
    return await summarizeSession(sessionId)
  })

  ipcMain.handle('db:delete-entity', (_, entityId: number) => {
    const result = deleteEntityById(entityId)
    console.log(`[IPC] Deleted entity ${entityId}: ${result}`)
    return result
  })

  // User Profile handlers
  ipcMain.handle('db:get-user-profile', () => {
    return getUserProfile()
  })

  ipcMain.handle('db:save-user-profile', (_, profile: UserProfile) => {
    saveUserProfile(profile)
    console.log('[IPC] User profile saved:', profile)
    return true
  })

  // Permission handlers
  ipcMain.handle('permissions:request-accessibility', () => {
    return requestAccessibilityPermission()
  })

  ipcMain.handle('permissions:open-accessibility-settings', () => {
    openAccessibilitySettings()
    return true
  })

  ipcMain.handle('permissions:open-screen-recording-settings', () => {
    openScreenRecordingSettings()
    return true
  })

  ipcMain.handle('permissions:open-microphone-settings', () => {
    openMicrophoneSettings()
    return true
  })

  ipcMain.handle('permissions:snap-plug-fix', (_event, plug: unknown) =>
    isSnapMediaPlug(plug) ? snapPlugFix(plug) : null
  )

  ipcMain.handle('permissions:open-files-and-folders-settings', () => {
    openFilesAndFoldersSettings()
    return true
  })

  ipcMain.handle('permissions:open-local-network-settings', () => {
    openLocalNetworkSettings()
    return true
  })

  ipcMain.handle('permissions:request-screen-recording', async () => {
    return await requestScreenRecordingPermission()
  })

  ipcMain.handle('permissions:relaunch', () => {
    requestApplicationRelaunch(app)
    return true
  })

  // === RAG CONVERSATION HANDLERS ===

  ipcMain.handle(
    'rag:create-conversation',
    (
      _,
      id: string,
      title?: string,
      projectId?: string | null,
      surface?: import('../shared/ipc-contracts').ConversationSurface
    ) => {
      const created = createRagConversation(id, title, projectId, surface)
      track('chat_created')
      return created
    }
  )

  // Both reads are bounded at their owner. `page` and `limit` are optional: a caller that wants
  // older conversations or more matches asks for them, and one that asks for nothing still gets a
  // page rather than the whole table.
  ipcMain.handle(
    'rag:get-conversations',
    (
      _,
      projectId?: string | null,
      page?: import('./database').RagConversationPage,
      surface?: import('../shared/ipc-contracts').ConversationSurface
    ) => getRagConversations(projectId, page, surface)
  )

  ipcMain.handle('rag:search-conversation-ids', (_, query: string, limit?: number) =>
    searchRagConversationIds(query, limit)
  )

  ipcMain.handle(
    'rag:set-conversation-project',
    async (_, id: string, projectId: string | null) => {
      const { setRagConversationProject } = await import('./database')
      setRagConversationProject(id, projectId)
      notifyRagConversationChanged({ conversationId: id, projectId })
      return true
    }
  )

  ipcMain.handle('rag:get-conversation', (_, id: string) => {
    return getRagConversation(id)
  })

  ipcMain.handle('rag:get-messages', (_, conversationId: string) => {
    return getRagMessages(conversationId)
  })

  ipcMain.handle(
    'rag:update-message',
    async (_e, conversationId: string, messageId: string, content: string, context?: unknown) => {
      const { updateRagMessage } = await import('./database')
      const updated = updateRagMessage(conversationId, messageId, content, context)
      // A streamed reply lands here: a task that ended before it keeps its outcome last.
      if (updated && keepTaskResultsLast(getDB(), conversationId)) {
        notifyRagConversationChanged({ conversationId })
      }
      return updated
    }
  )

  // Versions: retrying an answer or editing a question adds a version beside the old one.
  ipcMain.handle('rag:prepare-answer-version', async (_e, conversationId: string, ofUuid: string) =>
    (await import('./database')).prepareAnswerVersion(conversationId, ofUuid)
  )
  ipcMain.handle(
    'rag:add-message-version',
    async (
      _e,
      conversationId: string,
      ofUuid: string,
      role: 'user' | 'assistant',
      content: string,
      context?: unknown
    ) => {
      const version = (await import('./database')).addRagMessageVersion(
        conversationId,
        ofUuid,
        role,
        content,
        context
      )
      // A new version of the person's own message is an edit; of a reply, a regeneration.
      if (role === 'user') track('message_action', { action: 'edit' })
      return version
    }
  )
  ipcMain.handle(
    'rag:select-version',
    async (_e, conversationId: string, uuid: string, direction: number) =>
      (await import('./database')).selectRagMessageVersion(conversationId, uuid, direction)
  )

  ipcMain.handle('rag:truncate-messages', async (_e, conversationId: string, keepCount: number) => {
    const { truncateRagMessages } = await import('./database')
    return truncateRagMessages(conversationId, keepCount)
  })
  ipcMain.handle(
    'rag:add-message',
    (
      _,
      conversationId: string,
      role: 'user' | 'assistant',
      content: string,
      context?: unknown,
      placement?: { keepShownVersion?: boolean }
    ) => {
      // A reply that was streamed is already named, and keeps that name: every paired device has been
      // rendering it under this id, so the arriving record retires their live preview instead of
      // standing beside it. Read from the one owner of "what this device is generating", so no caller
      // has to pass it and none can forget to.
      const streamed = role === 'assistant' ? takeChatStreamMessageId(conversationId) : undefined
      // Cut short by quitting, a new version of an answer leaves the finished one shown.
      const keptPlace = cutShortByQuitting ? { keepShownVersion: true } : placement
      const added = addRagMessage(conversationId, role, content, context, streamed, keptPlace)
      // A task that ended before this reply was saved keeps its outcome as the Chat's last word.
      if (role === 'assistant' && keepTaskResultsLast(getDB(), conversationId)) {
        notifyRagConversationChanged({ conversationId })
      }
      return added
    }
  )

  ipcMain.handle('rag:update-conversation-title', (_, id: string, title: string) => {
    return updateRagConversationTitle(id, title)
  })

  ipcMain.handle('rag:delete-conversation', async (_, id: string) => {
    // Clean the conversation's generated artifacts too, so they don't orphan in
    // the library (D23) — same lifecycle tie deleteProject has for a project.
    const { deleteArtifactsForConversation } = await import('./artifacts')
    deleteArtifactsForConversation(id)
    const deleted = deleteRagConversation(id)
    track('item_deleted', { item: 'chat' })
    // Documents only this chat used go with it, now rather than at the 30-day cleanup.
    const documents = await import('./documents')
    const { forgetConversationExclusions } = await import('./documents/sqlite-store')
    forgetConversationExclusions(id)
    void documents.forgetUnreferencedDocuments()
    return deleted
  })

  // API credentials can be managed only through the trusted desktop IPC surface.
  ipcMain.handle('gateway:port', async () => (await import('./model-server')).getGatewayPort())
  ipcMain.handle('gateway:keys:list', async () =>
    (await import('./model-server')).gatewayApiKeySettings()
  )
  ipcMain.handle('gateway:keys:required', async (_, enabled: boolean) =>
    (await import('./model-server')).setGatewayApiKeyRequired(enabled)
  )
  ipcMain.handle(
    'gateway:keys:create',
    async (_, name: string, expiresAt: number | null, replaceId?: string) =>
      (await import('./model-server')).createGatewayApiKey(name, expiresAt, replaceId)
  )
  ipcMain.handle('gateway:keys:revoke', async (_, id: string) =>
    (await import('./model-server')).revokeGatewayApiKey(id)
  )
  // The models the gateway keeps loaded together: the saved set with its plan, a preview of a set's
  // plan before it is applied, and saving a set (which restarts the router).
  ipcMain.handle('gateway:keep-loaded:get', async () =>
    (await import('./model-server/keep-loaded')).keepLoadedState()
  )
  ipcMain.handle('gateway:keep-loaded:preview', async (_, ids: string[]) =>
    (await import('./model-server/keep-loaded')).keepLoadedState(Array.isArray(ids) ? ids : [])
  )
  ipcMain.handle('gateway:keep-loaded:set', async (_, ids: string[]) =>
    (await import('./model-server/keep-loaded')).setKeptModels(ids)
  )
  ipcMain.handle('gateway:keep-loaded:engine-update-ready', async () =>
    (await import('./model-server/keep-loaded')).keepLoadedEngineUpdateReady()
  )
  ipcMain.handle('gateway:keep-loaded:restart', async () =>
    (await import('./model-server/keep-loaded')).restartKeepLoaded()
  )

  // === SETTINGS HANDLERS ===

  // Onboarding asks this when its own flag is missing: browser storage can be lost (an update that
  // starts the new app before the old one quits), but saved chats or a chosen model mean the person
  // has been through it. Any chosen model counts: local or on a server, for chat or any other kind.
  ipcMain.handle('app:has-user-data', async () => {
    if (hasSavedChats()) return true
    const { getActiveModalities } = await import('./models-manager')
    return Object.values(getActiveModalities()).some((id) => id !== null)
  })

  ipcMain.handle('settings:get', () => {
    return getSettings()
  })

  // Settings → Tools → Web search. The key goes in, never back out.
  registerWebSearchIpc()
  registerFasterAnswersIpc()

  // Browsers paired through the extension bridge, and which are connected (Tasks > Web Use).
  ipcMain.handle('extension-bridge:browsers', () => listBridgeBrowsers())
  ipcMain.handle('extension-bridge:remove', (_e, id: string) => removeBridgeBrowser(id))
  // "Get the extension", from any screen: the store for this computer's default browser.
  ipcMain.handle('extension-bridge:get', async () => {
    const browser = (await defaultBrowserTarget().catch(() => null))?.name
    const { url } = productAction({ product: 'extension', browser })
    if (url) await (await import('electron')).shell.openExternal(url)
  })

  // App version (for the Settings footer — so users know what build they're on). A packaged app
  // reads its own; an unpackaged launch of a script reports Electron's, so it uses the build's.
  ipcMain.handle('app:version', () =>
    !app.isPackaged && typeof __OFFGRID_APP_VERSION__ === 'string'
      ? __OFFGRID_APP_VERSION__
      : app.getVersion()
  )

  // Settings → Language → "Check spelling": the switch shows what the window session does now.
  ipcMain.handle('spellcheck:enabled', async () => (await applySpellcheck()).enabled)

  ipcMain.handle('settings:save', async (_, key: string, value: unknown) => {
    // The gateway owns this one: it saves the switch and binds again so the change holds now.
    if (key === GATEWAY_ON_NETWORK_SETTING) {
      if (typeof value !== 'boolean') return false
      const { setGatewayOnNetwork } = await import('./gateway-network')
      await setGatewayOnNetwork(value)
      countInteraction('settings_changed', `gateway_on_network=${value}`)
      return true
    }
    if (key === COMPUTER_USE_SETTINGS_KEY) setComputerUseSettings(value)
    else if (key === WEB_USE_SETTINGS_KEY) setWebUseSettings(value)
    // Consent goes through its owner, which starts or discards the client. The renderer may set
    // the two toggles only; the anonymous ID and prompt history are main's.
    else if (isAnalyticsSettingKey(key)) {
      if (typeof value !== 'boolean') return false
      if (key === ANALYTICS_SETTING_KEYS.usage) analytics().setConsent({ usage: value }, 'settings')
      else if (key === ANALYTICS_SETTING_KEYS.crashes)
        analytics().setConsent({ crashes: value }, 'settings')
      else return false
    } else {
      saveSetting(key, value)
      if (key === SPELLCHECK_SETTING_KEY || key === 'appLanguage') {
        void applySpellcheck().catch((error: unknown) =>
          console.warn('[spellcheck] apply failed', error)
        )
      }
      // The key, and the value only when it is a switch: a typed value never leaves.
      if (/^[a-zA-Z][a-zA-Z0-9_]{1,47}$/.test(key)) {
        // snake_case, as OGAM names settings.
        const name = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
        countInteraction('settings_changed', typeof value === 'boolean' ? `${name}=${value}` : name)
      }
    }
    return true
  })

  // Per-modality runtime residency (on-demand vs in-memory/resident). The full map
  // drives the queue's mode-aware re-warm and each engine's job path.
  ipcMain.handle('runtime:residency:get', () => getResidency())
  ipcMain.handle('runtime:residency:set', async (_e, modality: Modality, mode: ResidencyMode) => {
    ;(await import('./best-settings')).markSpeedSettingsManual()
    return setResidencyMode(modality, mode)
  })
  ipcMain.handle('runtime:backend:choices', () => chips.choices())
  // OGAI-E: the same engine report as GET /v1/engines, for Settings.
  ipcMain.handle('runtime:engines', async () => {
    const [{ enginesReport }, { engineReportDeps }] = await Promise.all([
      import('./model-server/engine-run'),
      import('./model-server')
    ])
    return enginesReport(await engineReportDeps())
  })
  // "Try the GPU again": forget this session's demotion and restart the engine on its ladder.
  ipcMain.handle('runtime:backend:retry', async (_e, modality: BackendModality) => {
    chips.tryAgain(modality)
    chips.lookAgain()
    if (modality === 'llm') {
      const { llm } = await import('./llm')
      if (llm.shouldBeRunning()) await llm.restartSameModel()
    } else if (modality === 'grounding') {
      const { grounderRuntime } = await import('./vision/grounder-runtime')
      if (grounderRuntime.shouldBeRunning()) await grounderRuntime.restart()
    } else if (modality === 'decision') {
      const { decisionRuntime } = await import('./accessibility/decision-runtime')
      if (decisionRuntime.shouldBeRunning()) await decisionRuntime.restart()
    } else if (modality === 'tts') {
      await (await import('./tts')).ttsRuntime.evict()
    } else if (modality === 'embeddings') {
      await (await import('./embeddings')).embeddings.restart()
    }
    // Image and transcription load per job; their next job uses the restored ladder.
  })
  ipcMain.handle('runtime:backend:get', () => getBackendPreferences())
  ipcMain.handle(
    'runtime:backend:set',
    async (_e, modality: BackendModality, preference: BackendPreference) => {
      ;(await import('./best-settings')).markSpeedSettingsManual()
      const next = setBackendPreference(modality, preference)
      // Chat, image and the task engines take the new backend at their next load (the UI says
      // so); voice and search helpers restart between requests onto it.
      if (modality === 'embeddings') void (await import('./embeddings')).embeddings.restart()
      if (modality === 'tts') void (await import('./tts')).ttsRuntime.evict()
      return next
    }
  )
  ipcMain.handle('runtime:best-settings:apply', async () => {
    const { applyBestSettings } = await import('./best-settings')
    return applyBestSettings()
  })
  ipcMain.handle('runtime:best-settings:status', async () => {
    const { bestSettingsStatus } = await import('./best-settings')
    return bestSettingsStatus()
  })
  // Unload one modality's model from memory now (the "free RAM" button). Goes through
  // the same evict() seam as residency/shutdown; the engine reloads on next use.
  ipcMain.handle('runtime:unload', async (_e, modality: Modality | 'decision' | 'grounding') => {
    // Task models (the grounding specialist and the decision model) run their own servers; they
    // unload through the same evictor the task memory policy uses.
    if (modality === 'decision' || modality === 'grounding') {
      const { unloadModelRole } = await import('./model-memory')
      const freed = await unloadModelRole(modality)
      console.log(`[runtime] unload ${modality}: ${freed ? 'freed' : 'nothing registered'}`)
      return freed
    }
    const { unloadRuntime } = await import('./runtime-manager')
    const freed = await unloadRuntime(modality)
    console.log(`[runtime] unload ${modality}: ${freed ? 'freed' : 'nothing registered'}`)
    return freed
  })

  // Pipeline queue config — the user-facing controls for the shared scheduler.
  // Reads/writes go through modality-queue/config (single source for the keys) and
  // apply to the live queue immediately, so a toggle takes effect without a restart.
  ipcMain.handle('queue:config:get', async () => {
    const { readQueueConfig } = await import('./modality-queue/config')
    return readQueueConfig(getSetting)
  })
  ipcMain.handle(
    'queue:config:set',
    async (_e, patch: { enabled?: boolean; tier1Coexists?: boolean }) => {
      const { readQueueConfig, applyQueueConfig, QUEUE_ENABLED_KEY, TIER1_COEXIST_KEY } =
        await import('./modality-queue/config')
      const { modalityQueue } = await import('./modality-queue/queue')
      if (typeof patch.enabled === 'boolean') {
        saveSetting(QUEUE_ENABLED_KEY, patch.enabled)
      }
      if (typeof patch.tier1Coexists === 'boolean') {
        saveSetting(TIER1_COEXIST_KEY, patch.tier1Coexists)
      }
      const cfg = readQueueConfig(getSetting)
      applyQueueConfig(modalityQueue, cfg)
      return cfg
    }
  )
  // Live queue activity (running + queued jobs) for a status indicator.
  ipcMain.handle('queue:state', async () => {
    const { modalityQueue } = await import('./modality-queue/queue')
    return modalityQueue.getState()
  })

  // Fleet console IPC (console:*) is a pro feature — registered by pro's
  // activateMain, not here, so the open build doesn't ship it.

  // === PROMPT HANDLERS ===

  ipcMain.handle('prompts:get-all', () => {
    const defs = getAllPromptDefs()
    return defs.map((def) => ({
      ...def,
      currentTemplate:
        getPromptTemplate(def.key) !== def.defaultTemplate ? getPromptTemplate(def.key) : null
    }))
  })

  ipcMain.handle('prompts:save', (_, key: string, value: string) => {
    saveSetting(`prompt:${key}`, value)
    console.log(`[IPC] Prompt saved: ${key}`)
    return true
  })

  ipcMain.handle('prompts:reset', (_, key: string) => {
    resetPrompt(key)
    console.log(`[IPC] Prompt reset: ${key}`)
    return true
  })

  // === MODEL DOWNLOAD HANDLERS ===

  ipcMain.handle('model:check-status', async () => {
    const { llm } = await import('./llm')
    // A chat model on a remote server is as ready as one on disk.
    return {
      downloaded: llm.modelsExist() || llm.usesRemoteTextModel(),
      modelsDir: llm.getModelsDir()
    }
  })

  // === Off Grid AI MODEL CATALOG (text, vision, image, voice, transcription) ===

  // Model management lives in ./models-manager (one source of truth, shared with
  // the headless gateway HTTP admin endpoints). These IPC handlers are thin
  // wrappers; the download one adds a renderer progress broadcast.
  ipcMain.handle('models:catalog', () => import('./models-manager').then((m) => m.getCatalog()))
  // Models published in OGAD's catalog/models.json, fetched only when someone checks for them.
  const catalogChanged = (): void =>
    BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('models:inventory-changed'))
  void import('./models/remote-catalog').then((m) =>
    m.initRemoteModelCatalog(app.getPath('userData'), catalogChanged)
  )
  void import('./external-models').then((m) => m.onExternalModelsChanged(catalogChanged))
  ipcMain.handle('models:check-for-new', () =>
    import('./models/remote-catalog').then((m) => m.checkForNewModels())
  )
  ipcMain.handle('models:vision-status', () =>
    import('./models-manager').then((m) => m.getVisionStatuses())
  )
  ipcMain.handle('models:installed', () =>
    import('./models-manager').then((m) => m.listInstalled())
  )
  ipcMain.handle('models:search', (_, query: string, kind?: string, families?: string[]) =>
    import('./models-manager').then((m) => m.searchModels(query, kind, families))
  )
  ipcMain.handle('models:files', (_, modelId: string) =>
    import('./models-manager').then((m) => m.getModelFiles(modelId))
  )

  ipcMain.handle('models:engines', () =>
    import('./models/engine-versions').then((m) => m.listEngines())
  )
  ipcMain.handle('models:with-engine', (_, query: string, engine: 'litert' | 'mlx') =>
    import('./models/engine-versions').then((m) => m.listModelsWithEngine(query, engine))
  )
  ipcMain.handle('models:engine-versions', (_, modelId: string) =>
    import('./models/engine-versions').then((m) => m.listEngineVersions(modelId))
  )

  ipcMain.handle('models:download', async (_, modelId: string, fileName?: string) => {
    const { downloadModel } = await import('./models-manager')
    return downloadModel(
      modelId,
      (p) =>
        BrowserWindow.getAllWindows().forEach((w) =>
          w.webContents.send('model:download-progress', p)
        ),
      fileName
    )
  })
  ipcMain.handle('models:cancel-download', (_evt, modelId: string) =>
    import('./models-manager').then((m) => m.cancelDownload(modelId))
  )
  ipcMain.handle('models:delete', (_, modelId: string) =>
    import('./models-manager').then((m) => m.deleteModel(modelId))
  )

  // A new chat model can change MTP support and memory needs: refresh auto-managed settings.
  const refreshBestSettings = (): void => {
    void import('./best-settings')
      .then((m) => m.ensureBestSettings())
      .catch((error: unknown) => console.warn('[best-settings] refresh failed', error))
  }
  // A model can be chosen outside the window (the browser panel, the local API, a finished download).
  onChatModelChanged(() =>
    BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('models:chat-model-changed'))
  )
  ipcMain.handle('models:set-active', async (_, modelId: string, source?: unknown) => {
    const result = await import('./models-manager').then((m) => m.setActiveModel(modelId))
    refreshBestSettings()
    reportModelSelected(modelId, 'text', source, result)
    return result
  })
  // Single activation seam: route any model to the right backend by its kind.
  ipcMain.handle(
    'models:activate',
    async (_, modelId: string, requestedKind?: string, source?: unknown) => {
      const result = await import('./models-manager').then((m) =>
        m.activateModel(modelId, requestedKind)
      )
      refreshBestSettings()
      reportModelSelected(modelId, requestedKind, source, result)
      return result
    }
  )
  ipcMain.handle('models:get-active', () =>
    import('./models-manager').then((m) => m.getActiveModel())
  )
  // Active model ids across ALL modalities — the UI's single "what's active" source.
  ipcMain.handle('models:active-ids', () =>
    import('./models-manager').then((m) => m.getActiveModelIds())
  )
  ipcMain.handle(
    'models:set-active-modal',
    async (_, kind: string, modelId: string | null, source?: unknown) => {
      const result = await import('./models-manager').then((m) =>
        m.setActiveModalChoice(kind, modelId)
      )
      if (modelId) reportModelSelected(modelId, kind, source, result)
      return result
    }
  )
  ipcMain.handle('models:active-modalities', () =>
    import('./models-manager').then((m) => m.getActiveModalities())
  )
  ipcMain.handle('models:computer-use-active', () =>
    import('./vision/vision-task-model-strategy').then((m) =>
      m.getComputerUseActiveModelProjection()
    )
  )
  ipcMain.handle('models:web-use-active', () =>
    import('./vision/vision-task-model-strategy').then((m) => m.getWebUseActiveModelProjection())
  )
  // Every Models screen's view of the task models, and the one way to give a model a role.
  ipcMain.handle('models:task-roles', () =>
    import('./vision/vision-task-model-strategy').then((m) => m.getTaskRolesView())
  )
  ipcMain.handle('models:set-task-role', (_, task: unknown, role: unknown, modelId: unknown) =>
    import('./task-role-requests').then((m) => m.setTaskRoleFromRequest({ task, role, modelId }))
  )

  // Storage + download manager
  ipcMain.handle('models:storage', () => import('./models-manager').then((m) => m.getStorageInfo()))
  ipcMain.handle('models:choose-directory', async () => {
    const { dialog } = await import('electron')
    const fs = await import('node:fs')
    const current = (await import('./runtime-env')).modelsDir()
    const result = await dialog.showOpenDialog({
      title: 'Choose model storage folder',
      defaultPath: current,
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || !result.filePaths[0]) return { canceled: true }
    const directory = result.filePaths[0]
    const manager = await import('./models-manager')
    const downloads = manager.listDownloads()
    if (
      storageDownloadsActive() ||
      downloads.some((entry) => entry.status === 'queued' || entry.status === 'downloading')
    ) {
      return { error: 'Wait for model downloads to finish or cancel them, then try again.' }
    }
    try {
      const { saveModelStorageChoice } = await import('./model-storage-choice')
      const profile = app.getPath('userData')
      // An old folder this app can no longer read (a removed drive, or macOS privacy blocking
      // iCloud Drive) has nothing to move, and must never stop the person leaving it.
      const { modelStorageError } = await import('./runtime-env')
      const currentReadable = fs.existsSync(current) && modelStorageError(current) === null
      let currentFiles: string[] = []
      let sameFolder = false
      if (currentReadable) {
        try {
          currentFiles = fs.readdirSync(current)
          sameFolder = fs.realpathSync(current) === fs.realpathSync(directory)
        } catch {
          currentFiles = []
        }
      }
      let moved = false
      let left = false
      let unknownEntriesLeft = 0
      if (!sameFolder && currentFiles.length) {
        const choice = await dialog.showMessageBox({
          type: 'question',
          title: 'Existing model files',
          message: 'Move your existing model files to the new folder?',
          detail:
            'Move copies Off Grid model files and uses the new folder now. Old copies are removed after the next restart if verified. Unknown files stay in place. Leave adds the old folder as a folder to scan.',
          buttons: ['Move files', 'Leave files', 'Cancel'],
          defaultId: 0,
          cancelId: 2
        })
        if (choice.response === 2) return { canceled: true }
        if (choice.response === 0) {
          const moveResult = await moveModelStorage(profile, current, directory, {
            ownedFiles: [],
            loadOwnedFiles: async () =>
              (await manager.desktopCatalog()).flatMap((model) => model.files),
            downloadsActive: () =>
              manager
                .listDownloads()
                .some((entry) => entry.status === 'queued' || entry.status === 'downloading')
          })
          moved = true
          unknownEntriesLeft = moveResult.unknownEntriesLeft
        } else {
          const { leaveModelStorage } = await import('./model-storage-move')
          leaveModelStorage(profile, current, directory)
          left = true
        }
      }
      if (!moved && !left) saveModelStorageChoice(profile, directory)
      return { directory, moved, unknownEntriesLeft, restartRequired: !sameFolder }
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Cannot use this folder.' }
    }
  })
  ipcMain.handle('models:restart-for-directory', () => requestApplicationRelaunch(app))
  ipcMain.handle('models:embedding-choices', async () => {
    const { EMBEDDING_MODELS, getEmbeddingModelId } = await import('./embedding-model-choice')
    const active = getEmbeddingModelId()
    const models: Array<{ id: string; name: string; detail: string; badge?: string }> = [
      ...EMBEDDING_MODELS
    ]
    return {
      models: models.some((model) => model.id === active)
        ? models
        : [
            ...models,
            {
              id: active,
              name: active.split('/').pop() ?? active,
              detail: active,
              badge: 'Your model'
            }
          ],
      active
    }
  })
  ipcMain.handle('models:embedding-rebuild-status', async () => {
    const { getEmbeddingRebuildStatus } = await import('./embedding-index-rebuild')
    return getEmbeddingRebuildStatus()
  })
  ipcMain.handle('models:cancel-embedding-rebuild', async () => {
    const { cancelEmbeddingIndexRebuild } = await import('./embedding-index-rebuild')
    try {
      return { canceled: await cancelEmbeddingIndexRebuild() }
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : 'Could not restore the previous model.'
      }
    }
  })
  void import('./embedding-index-rebuild').then(({ onEmbeddingRebuildStatus }) => {
    onEmbeddingRebuildStatus((status) => {
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.send('models:embedding-rebuild-status-changed', status)
    })
  })
  let embeddingChoiceInProgress = false
  ipcMain.handle('models:choose-embedding', async (_, id: string) => {
    if (embeddingChoiceInProgress)
      return { error: 'Another embedding model change is in progress.' }
    embeddingChoiceInProgress = true
    try {
      const { dialog } = await import('electron')
      const { EMBEDDING_MODELS, getEmbeddingModelId, isEmbeddingModelId } =
        await import('./embedding-model-choice')
      if (!isEmbeddingModelId(id)) return { error: 'Unknown embedding model.' }
      const {
        cancelPendingEmbeddingChoice,
        getEmbeddingRebuildStatus,
        savePreviousEmbeddingChoice,
        startEmbeddingIndexRebuild
      } = await import('./embedding-index-rebuild')
      if (['preparing', 'rebuilding'].includes(getEmbeddingRebuildStatus().phase))
        return { error: 'Index rebuild is in progress.' }
      if (id === getEmbeddingModelId()) return { canceled: true }
      if (!EMBEDDING_MODELS.some((model) => model.id === id)) {
        try {
          await import('./embedding-hub').then((hub) => hub.verifyEmbeddingModel(id))
        } catch (error) {
          return { error: error instanceof Error ? error.message : 'Could not check this model.' }
        }
      }
      let itemCount: number | null = null
      try {
        itemCount = (await import('./embedding-index-rebuild')).estimateEmbeddingRebuildItems()
      } catch (error) {
        console.warn('[embeddings] could not estimate rebuild size', error)
      }
      const result = await dialog.showMessageBox({
        type: 'question',
        title: 'Change embedding model',
        message: 'Use this embedding model?',
        detail:
          itemCount === 0
            ? 'Nothing is indexed yet, so the switch is quick. The model may download on first use.'
            : `${itemCount === null ? 'Saved search and project knowledge indexes' : `About ${itemCount.toLocaleString()} search and knowledge entries`} will be indexed now. This can take a long time on large profiles. You can cancel during indexing and restore your previous model and indexes. The model may download on first use.`,
        buttons: ['Use and rebuild', 'Cancel'],
        defaultId: 0,
        cancelId: 1
      })
      if (result.response !== 0) return { canceled: true }
      try {
        const { embeddings } = await import('./embeddings')
        const dimensions = await embeddings.probeModel(id)
        savePreviousEmbeddingChoice()
        await embeddings.switchModel(id, dimensions)
        void startEmbeddingIndexRebuild().catch((error) =>
          console.error('[embeddings] index rebuild failed', error)
        )
        return { success: true }
      } catch (error) {
        cancelPendingEmbeddingChoice()
        return {
          error: error instanceof Error ? error.message : 'Could not load this embedding model.'
        }
      }
    } finally {
      embeddingChoiceInProgress = false
    }
  })
  ipcMain.handle('models:scan-folders', () =>
    import('./model-storage-choice').then((m) => m.readModelScanFolders(app.getPath('userData')))
  )
  ipcMain.handle('models:add-scan-folder', async () => {
    const { dialog } = await import('electron')
    const result = await dialog.showOpenDialog({
      title: 'Add a model folder',
      properties: ['openDirectory']
    })
    if (result.canceled || !result.filePaths[0]) return { canceled: true }
    try {
      const folders = await import('./model-storage-choice').then((m) =>
        m.addModelScanFolder(app.getPath('userData'), result.filePaths[0]!)
      )
      BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('models:inventory-changed'))
      settingsChanged()
      return { folders }
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Cannot read this folder.' }
    }
  })
  ipcMain.handle('models:remove-scan-folder', async (_, directory: string) => {
    const folders = await import('./model-storage-choice').then((m) =>
      m.removeModelScanFolder(app.getPath('userData'), directory)
    )
    BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('models:inventory-changed'))
    settingsChanged()
    return folders
  })
  ipcMain.handle('models:delete-orphans', () =>
    import('./models-manager').then((m) => m.deleteOrphans())
  )
  ipcMain.handle('models:downloads', () =>
    import('./models-manager').then((m) => m.listDownloads())
  )
  ipcMain.handle('models:retry-download', async (_, modelId: string) => {
    const { retryDownload } = await import('./models-manager')
    return retryDownload(modelId, (p) =>
      BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('model:download-progress', p))
    )
  })
  ipcMain.handle('models:clear-download', (_, modelId: string) =>
    import('./models-manager').then((m) => m.clearDownload(modelId))
  )
  ipcMain.handle('models:clear-downloads', () =>
    import('./models-manager').then((m) => m.clearInactiveDownloads())
  )
  ipcMain.handle(CACHE_CLEANUP_CHANNEL, () =>
    import('./cache-cleanup').then((m) => m.clearEphemeralCache())
  )
  // Import a local .gguf from disk (file picker → validate → copy → register).
  ipcMain.handle('models:import', async () => {
    const { dialog } = await import('electron')
    const r = await dialog.showOpenDialog({
      title: 'Import a local model',
      properties: ['openFile'],
      filters: [{ name: 'GGUF model', extensions: ['gguf'] }]
    })
    if (r.canceled || !r.filePaths[0]) return { canceled: true }
    const { importLocalModel } = await import('./models-manager')
    return importLocalModel(r.filePaths[0], (p) =>
      BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('model:download-progress', p))
    )
  })

  // --- Setup + system health -----------------------------------------------
  // One aggregated snapshot of every local component (chat LLM, gateway, vision,
  // embeddings, STT, TTS, image gen) for the Settings → Health panel.
  // Preview what "Configure for me" would pick for a mode (no side effects).
  ipcMain.handle('setup:recommendation', (_e, mode?: string) =>
    import('./setup').then((m) =>
      m.getRecommendation(mode as 'conservative' | 'balanced' | 'extreme' | undefined)
    )
  )
  // Full setup plan (chat + STT + TTS + image) for a mode, so the UI can list every
  // model "Configure for me" will download before the user commits.
  ipcMain.handle('setup:plan', (_e, mode?: string) =>
    import('./setup').then((m) =>
      m.getSetupPlan(mode as 'conservative' | 'balanced' | 'extreme' | undefined)
    )
  )
  // Whether the active chat model can read images (gate image attachments on this).
  ipcMain.handle('model:chat-vision', () => import('./llm').then((m) => m.llm.hasVision()))
  // The clipboard's text, for ⌘⇧V plain paste: the renderer is not allowed to read it.
  ipcMain.handle('clipboard:read-text', () => clipboard.readText())
  // Reliable text→clipboard (the renderer's navigator.clipboard is flaky in Electron).
  ipcMain.handle('clipboard:write-text', (_e, text?: string) => {
    try {
      clipboard.writeText(String(text ?? ''))
      return true
    } catch {
      return false
    }
  })
  // "Configure for me": pick a RAM-appropriate model, download, activate, start,
  // verify. Streams progress back to all windows via 'setup:progress'.
  ipcMain.handle('setup:cancel-download', (_e, modelId: string) =>
    import('./setup').then((setup) => setup.cancelSetupDownload(modelId))
  )
  ipcMain.handle('setup:quick-start', async () => {
    const { quickStart } = await import('./setup')
    return quickStart((p) =>
      BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('setup:progress', p))
    )
  })
  ipcMain.handle('setup:auto-configure', async (_e, selectedModelIds?: string[], mode?: string) => {
    const { autoConfigure } = await import('./setup')
    return autoConfigure(
      (p) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('setup:progress', p)),
      selectedModelIds,
      mode === 'conservative' || mode === 'balanced' || mode === 'extreme' ? mode : undefined
    )
  })
  // Restart a component. We only ever stop OUR OWN processes — never SIGKILL an
  // arbitrary PID holding the port (that could kill an unrelated user app, and the
  // handler is renderer-reachable). llm.restart() tears down our llama-server with
  // a command-name guard; the gateway just stops + restarts our own server.
  ipcMain.handle('system:restart', async (_e, id: string) => {
    if (id === 'chat') {
      const { llm } = await import('./llm')
      await llm.restart() // safely stops our llama-server (guarded) and respawns
      return { success: true }
    }
    if (id === 'gateway') {
      const { startModelServer, stopModelServer } = await import('./model-server')
      try {
        stopModelServer()
      } catch {
        /* not running */
      }
      try {
        await startModelServer()
        return { success: true }
      } catch (error) {
        console.error('[model-server] restart failed', error)
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    const step = NATIVE_STEPS.find((candidate) => nativeStepComponentId(candidate) === id)
    if (step) {
      nativeSteps().retry(step)
      return { success: true }
    }
    return { success: false, error: `cannot restart "${id}"` }
  })
  // Pre-activate RAM fit estimate (for a warning before loading a big model).
  ipcMain.handle('system:estimate-fit', (_e, modelId: string) =>
    import('./setup').then((m) => m.estimateModelFit(modelId))
  )

  // Open a safe web link or email draft in the user's default app.
  ipcMain.handle('app:open-external', async (_e, url: string) => {
    if (!/^(https:\/\/|mailto:)/i.test(url)) return { success: false }
    const { shell } = await import('electron')
    await shell.openExternal(url)
    return { success: true }
  })

  // Data & privacy — see and delete on-device data from one place.
  ipcMain.handle('data:summary', () => import('./data-privacy').then((m) => m.getDataSummary()))
  ipcMain.handle('data:clear', (_e, id: string, olderThanDays?: number) =>
    import('./data-privacy').then((m) =>
      m.clearCategory(
        id as 'chats' | 'memories' | 'captures' | 'meetings' | 'images' | 'videos',
        olderThanDays
      )
    )
  )
  ipcMain.handle('data:delete-all', () => import('./data-privacy').then((m) => m.deleteAllData()))

  // --- Image generation (stable-diffusion.cpp) ----------------------------
  ipcMain.handle('imagegen:status', async () => {
    const [{ imageGenStatus }, { displayModelName }] = await Promise.all([
      import('./imagegen'),
      import('./models-manager')
    ])
    const status = imageGenStatus()
    // `models` are file names the runtime loads; screens show these names.
    const modelNames: Record<string, string> = Object.fromEntries(
      status.models.map((id) => [id, displayModelName(id) ?? id])
    )
    return { ...status, modelNames }
  })

  const imageJobPublisher = (
    snapshot: import('../shared/image-generation-contract').ImageGenerationJobContract
  ): void => {
    if (snapshot.phase === 'running') {
      noteChatStreamImageProgress(
        snapshot.conversationId,
        snapshot.progress?.step,
        snapshot.progress?.total
      )
    } else if (snapshot.phase === 'succeeded') {
      endChatStreamForConversation(snapshot.conversationId, 'record_pending')
    } else if (snapshot.phase === 'failed' || snapshot.phase === 'cancelled') {
      endChatStreamForConversation(snapshot.conversationId, 'discarded')
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      window.webContents.send('imagegen:job-state', snapshot)
    }
  }
  const imageConversationPublisher = (conversationId: string): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed())
        window.webContents.send('imagegen:conversation-updated', conversationId)
    }
  }
  const imageJobPublisherReady = import('./imagegen/job-service').then(
    ({ imageGenerationJobs }) => {
      imageGenerationJobs.onChange(imageJobPublisher)
      imageGenerationJobs.onConversationUpdated(imageConversationPublisher)
      return imageGenerationJobs
    }
  )

  ipcMain.handle('imagegen:job-status', async () => {
    const imageGenerationJobs = await imageJobPublisherReady
    return imageGenerationJobs.status()
  })

  ipcMain.handle(
    'imagegen:generate',
    async (
      _e,
      params: import('./imagegen').ImageGenParams & {
        conversationId?: string
        projectId?: string | null
      }
    ) => {
      const imageGenerationJobs = await imageJobPublisherReady
      // Admission belongs to the job service. Reject before changing the conversation stream, so a
      // second request cannot reset or discard the identity of the image that is already running.
      imageGenerationJobs.assertCanStart()
      beginChatImageStream(params.conversationId)
      try {
        const messageId = currentChatStreamMessageId(params.conversationId)
        return await imageGenerationJobs.start({
          ...params,
          ...(messageId ? { messageId } : {})
        })
      } catch (error) {
        endChatStreamForConversation(params.conversationId, 'discarded')
        throw error
      }
    }
  )

  ipcMain.handle('imagegen:cancel', async () => {
    const imageGenerationJobs = await imageJobPublisherReady
    return imageGenerationJobs.cancel()
  })

  ipcMain.handle(
    'imagegen:conversation-persisted',
    async (_event, conversationId: string, messageId?: string) => {
      const imageGenerationJobs = await imageJobPublisherReady
      return imageGenerationJobs.acknowledgeConversation(conversationId, messageId)
    }
  )

  ipcMain.handle(
    'imagegen:list',
    async (_e, scope?: { conversationId?: string; projectId?: string | null }) => {
      const { listGeneratedImages } = await import('./imagegen')
      return listGeneratedImages(scope)
    }
  )

  ipcMain.handle('imagegen:style-thumbs', async () => {
    const { listStyleThumbs } = await import('./imagegen')
    return listStyleThumbs()
  })
  ipcMain.handle('imagegen:list-loras', async () => {
    const { listLoras } = await import('./imagegen')
    return listLoras()
  })
  ipcMain.handle('imagegen:reveal-loras', async () => {
    const { ensureLoraDir } = await import('./imagegen')
    const { shell } = await import('electron')
    const dir = ensureLoraDir()
    await shell.openPath(dir)
    return dir
  })
  ipcMain.handle('imagegen:download-lora', async (e, url: string, filename: string) => {
    const { downloadLora } = await import('./imagegen')
    return downloadLora(url, filename, (pct) => {
      try {
        e.sender.send('imagegen:lora-progress', { filename, pct })
      } catch {
        /* window gone */
      }
    })
  })

  ipcMain.handle('imagegen:delete', async (_e, p: string) => {
    const { deleteGeneratedImage } = await import('./imagegen')
    return deleteGeneratedImage(p)
  })

  ipcMain.handle('imagegen:export', async (e, srcPath: string, suggestedName?: string) => {
    const { dialog } = await import('electron')
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const res = await dialog.showSaveDialog(win!, {
      title: 'Save image',
      defaultPath: suggestedName || 'off-grid-image.png',
      filters: [{ name: 'PNG', extensions: ['png'] }]
    })
    if (res.canceled || !res.filePath) return false
    const { exportGeneratedImage } = await import('./imagegen')
    await exportGeneratedImage(srcPath, res.filePath)
    track('media_exported', { kind: 'image' })
    return true
  })

  // --- Local video library (free). Generation registers its own IPC from Pro. ---
  ipcMain.handle('videogen:status', async () =>
    (await import('./generated-videos/status')).videoGenerationStatus()
  )
  ipcMain.handle(
    'videogen:list',
    async (_event, scope?: { conversationId?: string; projectId?: string | null }) =>
      (await import('./generated-videos/library')).listGeneratedVideos(scope)
  )
  ipcMain.handle('videogen:delete', async (_event, candidate: string) =>
    (await import('./generated-videos/library')).deleteGeneratedVideo(candidate)
  )
  ipcMain.handle('videogen:export', async (event, source: string, suggestedName?: string) => {
    const { dialog } = await import('electron')
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const result = await dialog.showSaveDialog(win!, {
      title: 'Save video',
      defaultPath: suggestedName || 'off-grid-video.mp4',
      filters: [{ name: 'MP4 video', extensions: ['mp4'] }]
    })
    if (result.canceled || !result.filePath) return false
    await (await import('./generated-videos/library')).exportGeneratedVideo(source, result.filePath)
    // A film (its sidecar names a Studio story) ends the video_story flow when it is exported.
    const { readGeneratedVideoSidecar } = await import('./generated-videos/gallery-sidecar')
    const isFilm = Boolean(readGeneratedVideoSidecar(source).storyId)
    track('media_exported', { kind: isFilm ? 'film' : 'clip' })
    if (isFilm) {
      const { trackFlow } = await import('./analytics')
      trackFlow({ flow: 'video_story', action: 'step', step: 'exported' })
      trackFlow({ flow: 'video_story', action: 'finish', outcome: 'done' })
    }
    return true
  })

  // --- Agentic tool-calling (isolated, opt-in) ----------------------------
  ipcMain.handle('tools:list', async () => {
    const { listTools } = await import('./tools')
    return listTools()
  })
  ipcMain.handle('tools:set-enabled', async (_e, name: string, enabled: boolean) => {
    const { setToolEnabled } = await import('./tools')
    setToolEnabled(name, enabled)
  })
  ipcMain.handle('tools:chat', async (...args: Parameters<typeof toolsChatTurn>) => {
    const { runWithChatModel } = await import('./llm/chat-model-scope')
    const { getRemoteVisionServerForModel } = await import('./vision/remote-vision-server')
    const reference = args[3]?.modelReference
    const model = getRemoteVisionServerForModel(reference)
    // A pane's model whose server was turned off or removed fails as that model: it never runs
    // on the app-wide model in its place.
    if (reference && !model) throw new Error(await missingPaneModelMessage(reference))
    return runWithChatModel(model, () => toolsChatTurn(...args))
  })
  async function missingPaneModelMessage(reference: string): Promise<string> {
    const { parseRemoteVisionModelId } = await import('../shared/remote-vision-server')
    const { getRemoteVisionServerSettings } = await import('./vision/remote-vision-server')
    const serverId = parseRemoteVisionModelId(reference)?.serverId
    const server = getRemoteVisionServerSettings().servers.find(({ id }) => id === serverId)
    if (!server) return 'This pane’s model server was removed. Pick another model for this pane.'
    if (server.enabled === false)
      return `${server.name} is turned off. Turn it on in Settings, or pick another model for this pane.`
    return `${server.name} no longer offers this pane’s model. Pick another model for this pane.`
  }
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- the turn's result type is the tools:chat contract, inferred from its many returns
  async function toolsChatTurn(
    event: Electron.IpcMainInvokeEvent,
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
      /** What the user is doing now (God's context), added to the system prompt. */
      context?: string
      /** God's standing rules, which every reply follows. */
      rules?: readonly string[]
      /** A split-view pane's own remote model (a remote-vision: id), for this turn only. */
      modelReference?: string
    }
  ) {
    const { toolChat } = await import('./tools')
    const { modalityQueue, CHAT_JOB } = await import('./modality-queue/queue')
    const { imageGenerationRunsBesideChat } = await import('./imagegen')
    const streamId = opts?.streamId
    const sender = event.sender
    // Non-stream fallback (no streamId): buffer, no live deltas (matches streamAnswer).
    if (!streamId) {
      return modalityQueue.run(CHAT_JOB, async () => {
        const { result, modelName } = await runChatWithFallback(
          (attempt) =>
            withAIRequestPurpose('chat', () =>
              toolChat(query, history || [], { ...(opts || {}), ...attempt })
            ),
          deviceFallbackNotices(sender, streamId)
        )
        return modelName ? { ...result, metrics: { ...result.metrics, modelName } } : result
      })
    }
    // Streaming: same channel/queue/abort as streamAnswer, so a tools turn streams
    // thinking -> tool-call activity -> answer, and the stop button (rag:cancel) aborts it.
    const controller = replyController(streamId)
    bindChatStream(streamId, opts.conversationId, opts.thinking ? 'thinking' : 'waiting')
    let continuesAsMedia = false
    let answered = false
    let toolStarted = false
    // Files and terminal: inline approval cards and a command's live output, on this stream.
    const { makeAskUser } = await import('./workspace/ask')
    const sendWorkspace = (
      workspace: import('../shared/workspace-contract').WorkspaceLive
    ): void => {
      try {
        sender.send('rag:stream', { streamId, type: 'workspace', workspace })
      } catch {
        /* window gone */
      }
    }
    // A reload, a closed window or a crashed page drops the cards on screen, so a question still
    // waiting is answered "no" then; otherwise the turn waits forever for a click no card can give.
    const askAbort = new AbortController()
    const dropAsks = (): void => askAbort.abort()
    sender.once('did-navigate', dropAsks)
    sender.once('destroyed', dropAsks)
    sender.once('render-process-gone', dropAsks)
    const ask = makeAskUser(sendWorkspace, AbortSignal.any([controller.signal, askAbort.signal]))
    // Other chats answer while this one waits for the person's click.
    const askUser: typeof ask = (question) =>
      modalityQueue.whileWaiting(() => ask(question), controller.signal)
    try {
      const { result, modelName } = await modalityQueue.run(CHAT_JOB, () =>
        runChatWithFallback(
          (attempt) =>
            withAIRequestPurpose('chat', () =>
              toolChat(query, history || [], {
                ...opts,
                ...attempt,
                thinking: opts.thinking,
                signal: controller.signal,
                askUser,
                onLiveOutput: sendWorkspace,
                onDelta: (text, kind) => {
                  noteChatStreamDelta(streamId, text, kind)
                  try {
                    sender.send('rag:stream', { streamId, type: kind, text })
                  } catch {
                    /* window gone */
                  }
                },
                onStep: (call) => {
                  toolStarted = true
                  noteChatStreamToolStarted(streamId, call.name)
                  try {
                    sender.send('rag:stream', {
                      streamId,
                      type: 'step',
                      step: { kind: 'running_tool', name: call.name }
                    })
                  } catch {
                    /* window gone */
                  }
                },
                onActivity: (activity) => {
                  if (activity.kind === 'answer_discarded') resetChatStreamPartial(streamId)
                  try {
                    sender.send('rag:stream', { streamId, type: 'step', step: activity })
                  } catch {
                    /* window gone */
                  }
                },
                onToolResult: (call) => {
                  toolStarted = true
                  noteChatStreamToolCompleted(streamId, call.name, call.result, call.status)
                  try {
                    sender.send('rag:stream', { streamId, type: 'tool_result', call })
                  } catch {
                    /* window gone */
                  }
                },
                // A remote image server can start each picture while the model writes the next.
                ...(imageGenerationRunsBesideChat()
                  ? {
                      onImageRequest: (request: { prompt: string; enhancePrompt?: boolean }) => {
                        toolStarted = true
                        try {
                          sender.send('rag:stream', { streamId, type: 'image_request', request })
                        } catch {
                          /* window gone */
                        }
                      }
                    }
                  : {})
              })
            ),
          {
            signal: controller.signal,
            canRetry: () => !toolStarted,
            ...deviceFallbackNotices(sender, streamId),
            onModelChanged: (failed, next) => {
              resetChatStreamPartial(streamId)
              try {
                sender.send('rag:stream', {
                  streamId,
                  type: 'step',
                  step: { kind: 'model_changed', failed, next }
                })
              } catch {
                /* window gone */
              }
            }
          }
        )
      )
      answered = Boolean(result.answer.trim())
      // Stopped: the chat makes no picture or clip after it, so nothing else would end this turn.
      if (controller.signal.aborted) {
        continuesAsMedia = false
      } else if (result.imageRequests.length > 0) {
        continuesAsMedia = continueChatStreamWithImage(streamId)
      } else if (result.videoRequests?.length) {
        continuesAsMedia = continueChatStreamWithVideo(streamId)
      }
      // Said by the result too: nothing makes the stream's own 'done' reach the chat before it.
      const stopped = stoppedByQuitting(controller.signal, answered)
      const reply = stopped ? { ...result, stopped } : result
      return modelName ? { ...reply, metrics: { ...reply.metrics, modelName } } : reply
    } catch (error) {
      // The chat keeps the words and tools it has shown.
      if (stoppedByQuitting(controller.signal, answered)) return { stopped: true }
      throw error
    } finally {
      sender.removeListener('did-navigate', dropAsks)
      sender.removeListener('destroyed', dropAsks)
      sender.removeListener('render-process-gone', dropAsks)
      streamControllers.delete(streamId)
      if (!continuesAsMedia) endStreamedReply(sender, streamId, controller.signal, answered)
    }
  }

  // --- LLM inference settings (temperature, context window) ---------------
  // Settings carry the active model's context window, the same fact chat budgets read.
  // A pane's model reference scopes the call to that model (its own thinking choice); none = the active model.
  async function withPaneModel<T>(
    reference: string | undefined,
    task: () => Promise<T>
  ): Promise<T> {
    if (!reference) return task()
    const { runWithChatModel } = await import('./llm/chat-model-scope')
    const { getRemoteVisionServerForModel } = await import('./vision/remote-vision-server')
    const model = getRemoteVisionServerForModel(reference)
    if (!model) throw new Error(await missingPaneModelMessage(reference))
    return runWithChatModel(model, task)
  }
  ipcMain.handle('llm:get-settings', async (_e, modelReference?: string) => {
    const { llm } = await import('./llm')
    return withPaneModel(modelReference, async () => ({
      ...llm.getSettings(),
      contextWindow: await llm.contextWindowReport()
    }))
  })
  ipcMain.handle('llm:thinking-support', async () => {
    const { llm } = await import('./llm')
    return llm.thinkingSupport()
  })
  ipcMain.handle(
    'llm:set-settings',
    async (_e, s: import('./llm').LlmSettings, modelReference?: string) => {
      const { llm } = await import('./llm')
      const { isSpeedSettingsPatch } = await import('../shared/best-settings')
      if (isSpeedSettingsPatch(s)) (await import('./best-settings')).markSpeedSettingsManual()
      return withPaneModel(modelReference, async () => {
        await llm.setSettings(s)
        return { ...llm.getSettings(), contextWindow: await llm.contextWindowReport() }
      })
    }
  )
  ipcMain.handle('vision:remote-server:get', async () => {
    const { getRemoteVisionServerSettings } = await import('./vision/remote-vision-server')
    return getRemoteVisionServerSettings()
  })
  ipcMain.handle(
    'vision:remote-server:set',
    async (_e, update: import('../shared/remote-vision-server').RemoteVisionServerUpdate) => {
      const { setRemoteVisionServerSettings } = await import('./vision/remote-vision-server')
      ;(await import('./llm/remote-chat')).forgetRemoteServerFacts(update.endpoint)
      return setRemoteVisionServerSettings(update)
    }
  )
  ipcMain.handle(
    'vision:remote-server:test',
    async (_e, update: import('../shared/remote-vision-server').RemoteVisionServerUpdate) => {
      const { testRemoteVisionServer } = await import('./vision/remote-vision-server')
      ;(await import('./llm/remote-chat')).forgetRemoteServerFacts(update.endpoint)
      return testRemoteVisionServer(update)
    }
  )
  ipcMain.handle(
    'vision:remote-server:probe-images',
    async (
      _e,
      update: import('../shared/remote-vision-server').RemoteVisionServerUpdate,
      modelId: string
    ) => {
      const { probeRemoteImageInput } = await import('./vision/remote-vision-server')
      return probeRemoteImageInput(update, modelId)
    }
  )
  ipcMain.handle('vision:remote-server:remove', async (_e, serverId: string) => {
    const { removeRemoteVisionServer } = await import('./vision/remote-vision-server')
    return removeRemoteVisionServer(serverId)
  })
  // Cleanly unload the chat engine so it stops holding the model port (frees it for LM Studio /
  // another tool without force-quitting the app). Returns whether the port was actually freed.
  ipcMain.handle('llm:unload', async () => {
    const { llm } = await import('./llm')
    // The panel's contract: portFree = our engine is down (another app's engine never counts).
    const result = await llm.unload()
    return { outcome: result.outcome, portFree: result.stopped }
  })

  // --- Canvas / artifacts sandbox runtime ---------------------------------
  ipcMain.handle('artifacts:runtime', async (_e, kind: import('./artifacts').ArtifactKind) => {
    const { artifactRuntime } = await import('./artifacts')
    return artifactRuntime(kind)
  })
  setupArtifactPreviewIpc()
  ipcMain.handle(
    'artifacts:save',
    async (
      _e,
      a: {
        kind: import('./artifacts').ArtifactKind
        code: string
        title?: string
        conversationId?: string
        projectId?: string | null
      }
    ) => {
      const { saveArtifact } = await import('./artifacts')
      return saveArtifact(a)
    }
  )
  ipcMain.handle(
    'artifacts:list',
    async (_e, scope?: { conversationId?: string; projectId?: string | null }) => {
      const { listArtifacts } = await import('./artifacts')
      return listArtifacts(scope)
    }
  )
  ipcMain.handle('artifacts:delete', async (_e, id: string) => {
    const { deleteArtifact } = await import('./artifacts')
    return deleteArtifact(id)
  })

  // --- File attachments: any file -> text (read / parse / caption / transcribe) ---
  ipcMain.handle('files:process', async (_e, bytes: ArrayBuffer | Uint8Array, name: string) => {
    const { processUpload } = await import('./files')
    return processUpload(name, bytes)
  })
  // A picked or dropped file read where it is, so a large document never crosses IPC as bytes.
  ipcMain.handle('files:process-path', async (_e, filePath: string, name: string) => {
    const path = await import('path')
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('Invalid file.')
    const { processUploadPath } = await import('./files')
    return processUploadPath(
      filePath,
      typeof name === 'string' && name ? name : path.basename(filePath)
    )
  })

  // --- Documents in a chat: what the conversation holds, and which ones answers may use ---
  ipcMain.handle('documents:list', async (_e, conversationId: string) => {
    if (typeof conversationId !== 'string' || !conversationId) return []
    const { conversationDocuments } = await import('./documents/conversation-documents')
    const { excludedDocuments } = await import('./documents/sqlite-store')
    const { documentIngest, documentStore } = await import('./documents')
    const excluded = excludedDocuments(conversationId)
    const seen = new Set<string>()
    const rows: Record<string, unknown>[] = []
    for (const source of await conversationDocuments.list(conversationId)) {
      if (seen.has(source.id)) continue
      seen.add(source.id)
      const stored = await documentStore.getDocument(source.id)
      rows.push({
        id: source.id,
        name: source.name,
        kind: source.kind,
        path: source.path ?? null,
        pageCount: stored?.pageCount ?? 0,
        state: stored?.state ?? 'reading',
        unreadablePages: stored?.unreadablePages ?? 0,
        error: stored?.error ?? null,
        excluded: excluded.has(source.id),
        progress: documentIngest.progressOf(source.id) ?? null
      })
    }
    return rows
  })
  ipcMain.handle(
    'documents:set-excluded',
    async (_e, conversationId: string, documentId: string, excluded: boolean) => {
      if (typeof conversationId !== 'string' || typeof documentId !== 'string') return false
      const { setDocumentExcluded } = await import('./documents/sqlite-store')
      setDocumentExcluded(conversationId, documentId, excluded === true)
      return true
    }
  )
  // An allowed local media file as a data URL. The chat viewer uses this for uploaded PDFs, and
  // artifact download uses it to make exported HTML images work outside the app. Admission matches
  // ogcapture: so this renderer-reachable handler cannot read arbitrary local files.
  ipcMain.handle('files:data-url', async (_e, p?: string) => {
    try {
      const fs = await import('fs')
      const path = await import('path')
      const { app } = await import('electron')
      const { localMediaRoots } = await import('./media-roots')
      const { isPathAllowed } = await import('./media-range')
      const { mimeForExt } = await import('./mime')
      const resolved = path.resolve(p ?? '')
      if (!isPathAllowed(resolved, localMediaRoots(app.getPath('userData')))) return null
      const buf = await fs.promises.readFile(resolved)
      const ext = (resolved.split('.').pop() || '').toLowerCase()
      const mime = mimeForExt(ext)
      return `data:${mime};base64,${buf.toString('base64')}`
    } catch {
      return null
    }
  })

  // --- Skills (.skills folder, invoked from chat with /skill-name) ---
  ipcMain.handle('skills:list', async () => {
    const { listSkills } = await import('./skills')
    return listSkills()
  })
  ipcMain.handle('skills:get', async (_e, name: string) => {
    const { getSkill } = await import('./skills')
    return getSkill(name)
  })
  ipcMain.handle('skills:save', async (_e, input: import('./skills').SkillSaveInput) => {
    const { saveSkill } = await import('./skills')
    return saveSkill(input)
  })
  ipcMain.handle('skills:delete', async (_e, name: string) => {
    const { deleteSkill } = await import('./skills')
    return deleteSkill(name)
  })
  ipcMain.handle('skills:dir', async () => {
    const { skillsDir } = await import('./skills')
    return skillsDir()
  })
  ipcMain.handle(
    'filesystem:pick-folder',
    async (_event, input?: { title?: string; defaultPath?: string }) => {
      const { dialog } = await import('electron')
      const result = await dialog.showOpenDialog({
        title: input?.title ?? 'Choose a folder',
        ...(input?.defaultPath ? { defaultPath: input.defaultPath } : {}),
        properties: ['openDirectory', 'createDirectory']
      })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    }
  )

  // Which STT engine + model would run right now (provenance) + the installed transcription
  // models a picker can switch to (via the existing models:set-active-modal — this only lists).
  ipcMain.handle('transcription:active-info', async () =>
    (await import('./transcription/select')).readTranscriptionInfo()
  )

  /**
   * Keep the image a generation will be based on, and give it a name the mesh can use.
   *
   * The user picks an init image from their own disk. Referring to it there is not enough for two
   * reasons: the file can move or be deleted the moment the turn ends, and its path means nothing on
   * any other device. So it is copied into the app's own storage and given a uuid, which is what lets
   * it travel as an ordinary attachment on the message that used it.
   */
  ipcMain.handle('imagegen:keep-init-image', async (_e, sourcePath: string) => {
    const { preserveGeneratedImageSource } = await import('./imagegen')
    const id = crypto.randomUUID()
    const kept = preserveGeneratedImageSource(id, sourcePath)
    return kept ? { id, path: kept } : null
  })

  ipcMain.handle('imagegen:pick-image', async (e) => {
    const { dialog } = await import('electron')
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const res = await dialog.showOpenDialog(win!, {
      title: 'Choose an init image',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
    })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })
}
