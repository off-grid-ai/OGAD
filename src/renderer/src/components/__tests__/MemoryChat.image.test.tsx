// @vitest-environment jsdom
//
// TRUE terminal-artifact test for the image-gen drift fix (hygiene §D: assert the
// terminal artifact from the REAL entry point, not a re-implemented state machine).
//
// The terminal artifact is the `window.api.generateImage({...})` payload that crosses
// to the main process. Here we mount the REAL <MemoryChat/> under jsdom, fire REAL DOM
// events (open image mode + options, pick a model in the dropdown, type a steps value,
// type a prompt, click Send), and assert the payload the component actually handed to
// `generateImage`. Unlike the sibling image-params-wiring.test.ts — which replays a
// hand-written replica of the composer's state machine — nothing here re-implements the
// component: if the send path reads a stale local `imgSteps`, if the `[imgModel]` effect
// stops resolving the override, or if the dropdown's onChange stops routing through
// `setActiveModalModel`, this test goes RED because the REAL component produced the
// wrong payload.
//
// The two bugs this guards (both were user-visible):
//   (a) drift — composer showed steps=10 but generate ran the model default (28),
//       because a `[imgModel]` effect re-seeded local state and stomped the typed value.
//   (b) divergence — the composer's model dropdown didn't write through the same owner
//       as the Active-models panel, so the two disagreed on which model ran.

import { STOPPED_REPLY } from '../../../../shared/chat-history'
import { createVideoBoundary } from './harness/video-boundary'
import { afterEach, describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { render, screen, waitFor, cleanup, fireEvent, act, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DEFAULT_FEATURE_SWITCHES } from '@offgrid/features'
import { modelDisplayName } from '@offgrid/models'
import { MemoryChat } from '../MemoryChat'
import { TooltipProvider } from '../ui/tooltip'
import { clearRegisteredHooks, registerHook } from '../../bootstrap/hookRegistry'
import { CHAT_VIDEO_HOOK, type ChatVideoController } from '../../lib/chat-video'
import { SYNC_SUBSCRIBE_INCOMING_FILES_HOOK, type IncomingSharedFile } from '../../lib/sync-hooks'
import {
  imageMemoryGuardErrorMessage,
  type ImageGenerationJobContract
} from '../../../../shared/image-generation-contract'
import { followChatModel, invalidateLlmSettings } from '../../lib/settings-invalidation'
import { saveFeatureSwitches } from '../../lib/feature-switches-view'
import { CHAT_QUEUE_SETTINGS_KEY, getChatQueueStore } from '../../lib/chat-queue-store'

// The real app mounts MemoryChat inside a global TooltipProvider (App shell). Mirror
// that here so the composer's tooltip-wrapped controls render — this wraps the REAL
// component, it does not stub any of its behavior.
function renderChat(openTarget?: {
  conversationId?: string
  openGallery?: boolean
}): ReturnType<typeof render> {
  return render(
    <TooltipProvider>
      <MemoryChat openTarget={openTarget} />
    </TooltipProvider>
  )
}

const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
// Chat tabs persist across remounts; each journey needs a fresh synthetic profile.
beforeEach(() => window.localStorage.clear())
afterEach(() => {
  cleanup()
  if (originalOffsetHeight) {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
  }
})

const FEW_STEP = 'sdxl-lightning.gguf' // shared image-defaults: defaultSteps 10
const FULL = 'dreamlike-photoreal-v2.gguf' // shared image-defaults: defaultSteps 28
const QWEN = 'qwen_image_2.1-Q4_K.gguf'

type GenPayload = {
  steps?: number
  model?: string
  width?: number
  height?: number
  prompt?: string
  enhancePrompt?: boolean
  negativePrompt?: string
  seed?: number
  cfgScale?: number
  initImage?: string
  strength?: number
  allowUnsafeMemoryOverride?: boolean
  conversationId?: string
}

type ImageResult = {
  dataUrl: string
  path: string
  syncId?: string
  seed?: number
  model?: string
  prompt?: string
  width?: number
  height?: number
  steps?: number
  cfgScale?: number
  durationMs?: number
}
type ImageProgress = {
  phase: 'sampling' | 'decoding'
  step: number
  total: number
  secPerStep: number
  preview?: string
}
type GalleryImage = { path: string; name: string; mtime: number }
type TestConversation = {
  id: string
  title: string
  project_id: null
  created_at: string
  updated_at: string
  message_count: number
  last_role?: string | null
  last_content?: string | null
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

type ProcessImage = (
  bytes: ArrayBuffer,
  name: string
) => Promise<{ name: string; kind: 'image'; text: string; path?: string }>

type InstallApiOptions = {
  active: string
  models: string[]
  isPro?: boolean
  settings?: Record<string, unknown>
  styleThumbs?: Record<string, string>
  conversations?: TestConversation[]
  generate?: (payload: GenPayload) => Promise<ImageResult>
  chatVision?: boolean
  processFile?: Mock<ProcessImage>
  ragAnswer?: string
  /** Main-owned image job snapshot that imageGenJobStatus() reports on mount (reattach path). */
  jobStatus?: ImageGenerationJobContract
  /** Settings the store refuses to write once, as a full or locked disk would. */
  refuseFirstSaveOf?: string[]
  /** Seed per-conversation persisted messages (getRagMessages), keyed by conversation id. */
  messages?: Record<string, unknown[]>
  toolResult?: {
    answer: string
    toolCalls: { name: string; result: string }[]
    unified: never[]
    imageRequests?: { prompt: string; enhancePrompt?: boolean }[]
    metrics?: { decodeTokensPerSecond?: number; completionTokens?: number }
  }
}

type InstalledApi = {
  generateImage: Mock<(payload: GenPayload) => Promise<ImageResult>>
  emitConversationUpdated: (conversationId: string) => void
  /** A row another device wrote, now in this device's store (what a materialised sync op leaves). */
  storeMessage: (conversationId: string, row: unknown) => void
  emitJobState: (job: ImageGenerationJobContract) => void
  setActiveModalModel: Mock<(kind: string, model: string) => Promise<void>>
  toolChat: Mock<
    (...args: unknown[]) => Promise<{
      answer: string
      toolCalls: { name: string; result: string }[]
      unified: never[]
      imageRequests?: { prompt: string; enhancePrompt?: boolean }[]
      metrics?: { decodeTokensPerSecond?: number; completionTokens?: number }
    }>
  >
  exportGeneratedImage: Mock<(...args: unknown[]) => Promise<void>>
  addRagMessage: Mock<(...args: unknown[]) => Promise<{ id: number; uuid: string }>>
  updateRagMessage: Mock<(...args: unknown[]) => Promise<boolean>>
  imageGenConversationPersisted: Mock<(...args: unknown[]) => Promise<void>>
  getRagMessages: Mock<(id: string) => Promise<unknown[]>>
  cancelImageGen: Mock<() => void>
  chatVisionAvailable: Mock<() => Promise<boolean>>
  saveSetting: Mock<(key: string, value: unknown) => Promise<void>>
  setLlmSettings: Mock<(patch: Record<string, unknown>) => Promise<Record<string, unknown>>>
  processFile: Mock<ProcessImage>
  ragChat: Mock<(...args: unknown[]) => Promise<{ answer: string; context: { unified: never[] } }>>
  listGeneratedImages: Mock<() => Promise<GalleryImage[]>>
  replaceGeneratedGallery: (images: GalleryImage[]) => void
  emitIncomingFiles: (files: IncomingSharedFile[]) => void
  emitProgress: (value: ImageProgress) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Build a full in-process fake of the preload `window.api` bridge. Every method the
 *  component touches on mount / send is stubbed at the TRUE boundary (the IPC bridge),
 *  so the component code under test is 100% real. `generateImage` + `setActiveModalModel`
 *  are the assertion subjects; the rest resolve to inert defaults. */
function installApi(opts: InstallApiOptions): InstalledApi {
  const settings: Record<string, unknown> = { ...(opts.settings ?? {}) }
  const conversations = [...(opts.conversations ?? [])]
  const messages = new Map<string, unknown[]>(Object.entries(opts.messages ?? {}))
  const generatedGallery: GalleryImage[] = []
  let activeImageConversation: string | null = null
  let jobStateCb: ((job: ImageGenerationJobContract) => void) | null = null
  let convUpdatedCb: ((conversationId: string) => void) | null = null
  let incomingFilesCb: ((files: IncomingSharedFile[]) => void) | null = null
  registerHook(SYNC_SUBSCRIBE_INCOMING_FILES_HOOK, (cb: typeof incomingFilesCb) => {
    incomingFilesCb = cb
    return () => {
      incomingFilesCb = null
    }
  })
  const generate =
    opts.generate ??
    (async (payload: GenPayload) => ({
      dataUrl: 'data:image/png;base64,AAAA',
      path: '/tmp/out.png',
      seed: payload.seed,
      model: payload.model,
      prompt: payload.prompt
    }))
  const generateImage = vi.fn<(payload: GenPayload) => Promise<ImageResult>>(async (payload) => {
    activeImageConversation = payload.conversationId ?? null
    const result = await generate(payload)
    generatedGallery.unshift({
      path: result.path,
      name: result.path.split('/').pop() ?? 'generated.png',
      mtime: Date.now()
    })
    return result
  })
  const setActiveModalModel = vi.fn<(kind: string, model: string) => Promise<void>>(async () => {})
  // The agentic path's single entry point. Returns a benign text answer with no
  // imageRequest, so if the turn reaches the agent no generateImage call follows —
  // making "generateImage was/ wasn't called" an unambiguous terminal artifact.
  const toolChat = vi.fn(async () =>
    opts.toolResult
      ? structuredClone(opts.toolResult)
      : { answer: opts.ragAnswer ?? 'A red fox is standing in snow.', toolCalls: [], unified: [] }
  )
  const cancelImageGen = vi.fn<() => void>()
  const exportGeneratedImage = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})
  let nextStoredMessageId = 1
  const addRagMessage = vi.fn(async () => {
    const id = nextStoredMessageId++
    return { id, uuid: `stored-message-${id}` }
  })
  const updateRagMessage = vi.fn(async () => true)
  const imageGenConversationPersisted = vi.fn(async () => {})
  // Timestamps are filled in where a seed omitted one. The renderer projects each row through
  // projectSyncedMessageTurn, which returns null for a message it cannot order, so an untimestamped
  // row is silently dropped and the conversation renders empty. The table this stands for always has
  // one - SQLite's CURRENT_TIMESTAMP default, in this shape.
  const getRagMessages = vi.fn(async (id: string) =>
    (messages.get(id) ?? []).map((row, index) => ({
      created_at: `2026-01-01 09:00:0${index}`,
      ...(row as Record<string, unknown>)
    }))
  )
  const chatVisionAvailable = vi.fn(async () => opts.chatVision ?? true)
  const processFile =
    opts.processFile ??
    vi.fn<ProcessImage>(async (_bytes: ArrayBuffer, name: string) => ({
      name,
      kind: 'image' as const,
      text: '',
      path: `/uploads/${name}`
    }))
  const ragChat = vi.fn(async (..._args: unknown[]) => ({
    answer: opts.ragAnswer ?? 'A red fox is standing in snow.',
    context: { unified: [] as never[] }
  }))
  const listGeneratedImages = vi.fn(async () => generatedGallery.map((image) => ({ ...image })))
  const refusedOnce = new Set(opts.refuseFirstSaveOf ?? [])
  const saveSetting = vi.fn(async (k: string, v: unknown) => {
    if (refusedOnce.delete(k)) throw new Error(`could not write ${k}: disk full`)
    settings[k] = v
  })
  // The engine's settings, as main keeps them (thinking is the active model's own value).
  const llmSettings: Record<string, unknown> = {}
  const setLlmSettings = vi.fn(async (patch: Record<string, unknown>) =>
    Object.assign(llmSettings, patch)
  )
  const api = {
    isPro: opts.isPro ?? false,
    // --- assertion subjects ---
    generateImage,
    setActiveModalModel,
    // --- image engine probe (drives imgModels + imgModel on mount) ---
    imageGenStatus: vi.fn(async () => ({
      available: true,
      models: opts.models,
      active: opts.active,
      // Main names each model file for display (ipc image:status); the screen shows these names.
      modelNames: Object.fromEntries(opts.models.map((id) => [id, modelDisplayName(id) ?? id]))
    })),
    cancelImageGen,
    // --- main-owned image job (the reattach-on-remount path) ---
    imageGenJobStatus: vi.fn(
      async (): Promise<ImageGenerationJobContract> =>
        opts.jobStatus ?? {
          id: null,
          phase: 'idle',
          conversationId: null,
          projectId: null,
          stage: null,
          enhancedPrompt: '',
          progress: null,
          outputPath: null,
          error: null,
          startedAt: null,
          finishedAt: null
        }
    ),
    ...createVideoBoundary(),
    onImageGenJobState: vi.fn((cb: (job: ImageGenerationJobContract) => void) => {
      jobStateCb = cb
      return () => {
        jobStateCb = null
      }
    }),
    onImageGenConversationUpdated: vi.fn((cb: (conversationId: string) => void) => {
      convUpdatedCb = cb
      return () => {
        convUpdatedCb = null
      }
    }),
    // --- conversation + persistence seams touched by the send path ---
    getRagConversations: vi.fn(async () => conversations.map((item) => ({ ...item }))),
    getRagConversation: vi.fn(async (id: string) => conversations.find((item) => item.id === id)),
    getRagMessages,
    createRagConversation: vi.fn(async (id: string, title: string) => {
      conversations.unshift({
        id,
        title,
        project_id: null,
        created_at: '2026-07-17T00:00:00.000Z',
        updated_at: '2026-07-17T00:00:00.000Z',
        message_count: 0
      })
      messages.set(id, [])
    }),
    addRagMessage,
    updateRagMessage,
    imageGenConversationPersisted,
    pickImageForGen: vi.fn(async () => '/uploads/reference.png'),
    keepInitImage: vi.fn(async () => ({ id: 'kept-init', path: '/kept/reference.png' })),
    saveArtifact: vi.fn(async () => {}),
    exportGeneratedImage,
    // --- settings round-trip (per-model override persistence) ---
    getSettings: vi.fn(async () => settings),
    saveSetting,
    getLlmSettings: vi.fn(async () => ({ ...llmSettings })),
    setLlmSettings,
    // --- misc mount-time calls (inert) ---
    listProjects: vi.fn(async () => []),
    listArtifacts: vi.fn(async () => []),
    listGeneratedImages,
    styleThumbs: vi.fn(async () => ({ ...(opts.styleThumbs ?? {}) })),
    listSkills: vi.fn(async () => []),
    onRagStream: vi.fn(() => () => {}),
    // A file made in the page (jsdom) is an in-memory blob: the preload finds no path on disk for it.
    filePath: (): string => '',
    // Documents in a chat (preload `documents`): none attached.
    documents: {
      list: async (): Promise<unknown[]> => [],
      setExcluded: async (): Promise<void> => undefined,
      onProgress: (): (() => void) => () => undefined
    },
    chatVisionAvailable,
    processFile,
    ragChat,
    toolChat
  }
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  return {
    generateImage,
    setActiveModalModel,
    toolChat,
    exportGeneratedImage,
    getRagMessages,
    addRagMessage,
    updateRagMessage,
    imageGenConversationPersisted,
    cancelImageGen,
    chatVisionAvailable,
    saveSetting,
    setLlmSettings,
    processFile,
    ragChat,
    listGeneratedImages,
    replaceGeneratedGallery(images: GalleryImage[]): void {
      generatedGallery.splice(0, generatedGallery.length, ...images)
    },
    emitIncomingFiles(files: IncomingSharedFile[]): void {
      incomingFilesCb?.(files)
    },
    emitProgress(value: ImageProgress): void {
      if (!activeImageConversation) return
      jobStateCb?.({
        id: 'live-image-job',
        phase: 'running',
        conversationId: activeImageConversation,
        projectId: null,
        stage: value.phase === 'decoding' ? 'decoding' : 'generating',
        enhancedPrompt: '',
        progress: value,
        outputPath: null,
        error: null,
        startedAt: 1,
        finishedAt: null
      })
    },
    storeMessage(conversationId: string, row: unknown): void {
      messages.set(conversationId, [...(messages.get(conversationId) ?? []), row])
    },
    emitConversationUpdated(conversationId: string): void {
      convUpdatedCb?.(conversationId)
    },
    emitJobState(job: ImageGenerationJobContract): void {
      jobStateCb?.(job)
    }
  }
}

/** Drive the composer into image mode with the options panel open. */
async function openImageComposer(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(await screen.findByRole('button', { name: /^image$/i }))
  // Turning on image mode reveals the "Image options" toggle (a re-render). Wait for
  // it to mount before clicking, so a cold first-test mount doesn't race the click.
  const opts = await screen.findByRole('button', { name: /image options/i }, { timeout: 3000 })
  await user.click(opts)
}

/** The steps control is a slider bounded 4..50; find it by its slider role and name. */
/**
 * Picks an option from the composer's library select with the keyboard. jsdom gives every
 * element a 0x0 box, so the resizable panels in Chat take every pointer press as a drag of their
 * handle: open the list with the arrow key and choose with Enter, as a keyboard user would.
 */
async function chooseOption(
  user: Pick<ReturnType<typeof userEvent.setup>, 'keyboard'>,
  trigger: HTMLElement,
  name: string
): Promise<void> {
  act(() => trigger.focus())
  await user.keyboard('{ArrowDown}')
  const option = await screen.findByRole('option', { name })
  act(() => option.focus())
  await user.keyboard('{Enter}')
}

function stepsSlider(): HTMLElement {
  return screen.getByRole('slider', { name: 'Steps' })
}

/** Move a slider to `value` from the keyboard: Home to its minimum, then one arrow per step. */
async function slideTo(
  user: ReturnType<typeof userEvent.setup>,
  slider: HTMLElement,
  value: number,
  step: number
): Promise<void> {
  slider.focus()
  const steps = Math.round((value - Number(slider.getAttribute('aria-valuemin'))) / step)
  await user.keyboard('{Home}' + '{ArrowRight}'.repeat(steps))
}

async function setSteps(user: ReturnType<typeof userEvent.setup>, value: number): Promise<void> {
  await slideTo(user, stepsSlider(), value, 1)
}

async function sendPrompt(user: ReturnType<typeof userEvent.setup>, prompt: string): Promise<void> {
  const textarea = screen.getByPlaceholderText(/describe an image to generate/i)
  ;(textarea as HTMLTextAreaElement).focus()
  await user.type(textarea, prompt, { skipClick: true })
  await user.click(screen.getByRole('button', { name: /^send$/i }))
}

describe('<MemoryChat/> image mode — the generateImage payload is the terminal artifact', () => {
  beforeEach(() => {
    cleanup()
    vi.clearAllMocks()
    // jsdom has no layout engine. Polyfill the layout APIs MemoryChat + Radix touch so
    // an effect doesn't throw an async ResizeObserver/scroll error that taints the run.
    ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:attachment-preview')
    })
    Object.defineProperty(File.prototype, 'arrayBuffer', {
      configurable: true,
      value: async () => new ArrayBuffer(8)
    })
    // jsdom gives the virtualized conversation list a zero-height viewport.
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        return this.classList.contains('overflow-y-auto') ? 600 : 0
      }
    })
  })

  it('opens the real Gallery when a synced generated-file destination targets it', async () => {
    installApi({ active: FULL, models: [FULL] })
    renderChat({ openGallery: true })
    expect(await screen.findByRole('dialog', { name: 'Gallery' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^images/i })).toBeTruthy()
  })

  it('shows bundled style previews without a runtime generation control', async () => {
    const user = userEvent.setup()
    installApi({
      active: FULL,
      models: [FULL],
      styleThumbs: {
        Photoreal: '/app/resources/style-thumbs/Photoreal.png',
        Cinematic: '/app/resources/style-thumbs/Cinematic.png'
      }
    })
    renderChat()

    await user.click(await screen.findByRole('button', { name: /^image$/i }))
    expect(screen.queryByAltText('Photoreal')).toBeNull()
    const imageOptions = await screen.findByRole('button', { name: /image options/i })
    await user.click(imageOptions)

    expect((await screen.findByAltText('Photoreal')).getAttribute('src')).toBe(
      'ogcapture:///app/resources/style-thumbs/Photoreal.png'
    )
    expect(screen.getByAltText('Photoreal').closest('button')?.className).toContain('aspect-[16/9]')
    expect((await screen.findByAltText('Cinematic')).getAttribute('src')).toBe(
      'ogcapture:///app/resources/style-thumbs/Cinematic.png'
    )
    expect(screen.queryByRole('button', { name: /generate previews/i })).toBeNull()

    const photoreal = screen.getByAltText('Photoreal').closest('button')!
    await user.click(photoreal)
    expect(photoreal.getAttribute('aria-pressed')).toBe('true')
    await user.click(imageOptions)
    expect(screen.queryByAltText('Photoreal')).toBeNull()
    await user.click(imageOptions)
    expect(screen.getByAltText('Photoreal').closest('button')?.getAttribute('aria-pressed')).toBe(
      'true'
    )
  })

  it('shows the same style previews inline when Image is opened in an existing chat', async () => {
    const user = userEvent.setup()
    const conv: TestConversation = {
      id: 'existing-image-chat',
      title: 'Existing image chat',
      project_id: null,
      created_at: '2026-07-17T00:00:00.000Z',
      updated_at: '2026-07-17T00:00:00.000Z',
      message_count: 1
    }
    installApi({
      active: FULL,
      models: [FULL],
      conversations: [conv],
      messages: {
        [conv.id]: [{ id: 1, role: 'user', content: 'Draw a dog' }]
      },
      styleThumbs: {
        Photoreal: '/app/resources/style-thumbs/Photoreal.png',
        Cinematic: '/app/resources/style-thumbs/Cinematic.png'
      }
    })
    renderChat({ conversationId: conv.id })

    expect(await screen.findByText('Draw a dog')).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: /^image$/i }))
    expect(screen.queryByRole('region', { name: 'Image style presets' })).toBeNull()
    await user.click(await screen.findByRole('button', { name: /image options/i }))

    expect((await screen.findByAltText('Photoreal')).getAttribute('src')).toBe(
      'ogcapture:///app/resources/style-thumbs/Photoreal.png'
    )
    expect(screen.getByRole('region', { name: 'Image style presets' })).toBeTruthy()
    expect(screen.getByAltText('Photoreal').closest('button')?.className).toContain('h-48')
    expect((await screen.findByAltText('Cinematic')).getAttribute('src')).toBe(
      'ogcapture:///app/resources/style-thumbs/Cinematic.png'
    )
  })

  it('reloads a received image while Gallery is open, then Escape restores trigger focus', async () => {
    const user = userEvent.setup()
    const api = installApi({ active: FULL, models: [FULL], isPro: true })
    renderChat()

    const trigger = await screen.findByRole('button', { name: 'Gallery' })
    act(() => {
      api.emitIncomingFiles([
        {
          syncId: 'sync-image',
          name: 'synced-image.png',
          fileSize: 10,
          mimeType: 'image/png',
          kind: 'generated-image'
        }
      ])
    })
    await user.click(trigger)
    expect(await screen.findByRole('dialog', { name: 'Gallery' })).toBeTruthy()
    await waitFor(() => expect(api.listGeneratedImages).toHaveBeenCalledTimes(1))

    api.replaceGeneratedGallery([
      { path: '/received/synced-image.png', name: 'synced-image.png', mtime: 1 }
    ])
    act(() => api.emitIncomingFiles([]))

    expect(await screen.findByAltText('synced-image.png')).toBeTruthy()
    expect(api.listGeneratedImages).toHaveBeenCalledTimes(2)

    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Gallery' })).toBeNull()
    })
    expect(document.activeElement).toBe(trigger)
  })

  it('closes Gallery when the user clicks its scrim', async () => {
    const user = userEvent.setup()
    installApi({ active: FULL, models: [FULL] })
    renderChat()

    const trigger = await screen.findByRole('button', { name: 'Gallery' })
    await user.click(trigger)
    expect(await screen.findByRole('dialog', { name: 'Gallery' })).toBeTruthy()

    const scrim = document.querySelector<HTMLElement>('[data-testid="side-panel-backdrop"]')
    expect(scrim).not.toBeNull()
    await user.click(scrim!)

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Gallery' })).toBeNull()
    })
    expect(document.activeElement).toBe(trigger)
  })

  it('renders the conversation list as an accessible resizable panel without a fixed inner width', async () => {
    installApi({ active: FULL, models: [FULL] })
    renderChat()

    const resizeHandle = await screen.findByRole('separator', {
      name: 'Resize conversation list'
    })
    expect(resizeHandle.className).toContain('cursor-col-resize')
    const historyPanel = document.querySelector<HTMLElement>(
      '[data-panel-id="conversation-history"]'
    )
    expect(historyPanel).not.toBeNull()
    expect(historyPanel?.dataset.panelSize).toBe('20.0')
    expect(historyPanel?.querySelector('.w-64')).toBeNull()
    expect(historyPanel?.className).toContain('transition-[flex-grow]')
    const newChat = screen.getByRole('button', { name: 'New chat' })
    expect(newChat.parentElement?.className).toContain('px-2')
    expect(newChat.parentElement?.className).not.toContain('p-3')
    expect(document.querySelector('[data-panel-id="chat"]')?.className).toContain(
      'transition-[flex-grow]'
    )
    const toggle = screen.getByRole('button', { name: 'Collapse conversation list' })
    // The toggle sits in the page header, not inside the list it collapses.
    expect(toggle.closest('[data-slot="page-header"]')).not.toBeNull()
    expect(historyPanel?.querySelector('[aria-label="Collapse conversation list"]')).toBeNull()
    expect(screen.queryByTitle('Show conversations')).toBeNull()
  })

  it('shows a clean enhanced-prompt preview without model protocol in the conversation list', async () => {
    installApi({
      active: FULL,
      models: [FULL],
      conversations: [
        {
          id: 'enhanced-prompt-chat',
          title: 'Draw a dog',
          project_id: null,
          created_at: '2026-08-21T08:00:00.000Z',
          updated_at: '2026-08-21T08:00:00.000Z',
          message_count: 2,
          last_role: 'assistant',
          last_content:
            '<think>__LABEL:Enhanced prompt__\nA sleek black dog in soft morning light.</think>'
        }
      ]
    })
    renderChat()

    expect(await screen.findByText('A sleek black dog in soft morning light.')).toBeTruthy()
    expect(screen.queryByText(/<think>|__LABEL:/)).toBeNull()
  })

  it('carries the USER-typed steps (10), not the model default (28), and the picked model', async () => {
    const user = userEvent.setup()
    // Engine reports the full checkpoint (default 28) active, plus the few-step one.
    const { generateImage, setActiveModalModel } = installApi({
      active: FULL,
      models: [FULL, FEW_STEP]
    })
    renderChat()

    await openImageComposer(user)
    // Model select must be present (imgModels.length > 1) and reflect the active model.
    const modelSelect = await screen.findByRole('combobox', { name: 'Model' }, { timeout: 3000 })
    expect(modelSelect.textContent).toContain(modelDisplayName(FULL))

    // User overrides steps to 10 (the model's default is 28).
    await setSteps(user, 10)
    await sendPrompt(user, 'a red fox in the snow')

    await waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1))
    const payload = generateImage.mock.calls[0]![0] as GenPayload
    // Bug (a): the send path used to hand over the stomped default (28). Assert 10.
    expect(payload.steps).toBe(10)
    expect(payload.steps).not.toBe(28)
    // The model is the active/picked one, carried through to the engine.
    expect(payload.model).toBe(FULL)
    // Bug (b): the composer binds to the shared owner. On mount it reads active; a
    // dropdown change writes through setActiveModalModel (asserted in the next test).
    expect(setActiveModalModel).toBeTruthy()
  })

  it('sends an init image for vision-aware enhancement and closes image options after send', async () => {
    const turn = deferred<ImageResult>()
    const user = userEvent.setup()
    const { generateImage } = installApi({
      active: 'qwen_image_2.1-Q4_K.gguf',
      models: ['qwen_image_2.1-Q4_K.gguf'],
      generate: () => turn.promise
    })
    renderChat()

    await openImageComposer(user)
    expect(screen.getByLabelText('Steps')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /init image/i }))
    await sendPrompt(user, 'Replace the model names with generic labels')

    await waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1))
    const payload = generateImage.mock.calls[0]![0]
    expect(payload.initImage).toBe('/kept/reference.png')
    expect(payload.prompt).toBe('Replace the model names with generic labels')
    expect(payload.enhancePrompt).toBe(true)
    expect(screen.queryByLabelText('Steps')).toBeNull()

    turn.resolve({
      dataUrl: 'data:image/png;base64,AAAA',
      path: '/generated/edited.png',
      prompt: payload.prompt
    })
    expect(await screen.findByAltText('Generated')).toBeTruthy()
  })

  it('shows a new image chat in the sidebar and tab before generation finishes', async () => {
    const turn = deferred<ImageResult>()
    const user = userEvent.setup()
    const { generateImage } = installApi({
      active: FULL,
      models: [FULL],
      generate: () => turn.promise
    })
    renderChat()

    await openImageComposer(user)
    const title = 'A lighthouse at night'
    await sendPrompt(user, title)
    await waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1))

    await waitFor(
      () => {
        expect(document.querySelector('aside')?.textContent).toContain(title)
        expect(screen.getByRole('button', { name: title })).toBeTruthy()
      },
      { timeout: 5000 }
    )
    expect(screen.queryByText('Untitled')).toBeNull()

    turn.resolve({
      dataUrl: 'data:image/png;base64,AAAA',
      path: '/generated/lighthouse.png',
      prompt: title
    })
    expect(await screen.findByAltText('Generated')).toBeTruthy()
  })

  it('reattaches an in-flight image job on remount and shows the progress panel (survives navigation)', async () => {
    // A job was started, then the user left the Chat screen and came back → MemoryChat remounts.
    // Main still reports the job running for this conversation; the fresh mount must re-derive the
    // VISIBLE in-flight UI (the progress panel), not just the internal owner. Regresses the
    // "it generated but the UI didn't show it" bug: reattach restores generatingConvs (the panel's
    // render gate), not only imageGenConv. Delete the markGenerating call in observe() → this fails.
    const conv: TestConversation = {
      id: 'c-img',
      title: 'Aurora',
      project_id: null,
      created_at: '2026-07-17T00:00:00.000Z',
      updated_at: '2026-07-17T00:00:00.000Z',
      message_count: 0
    }
    installApi({
      active: FULL,
      models: [FULL],
      conversations: [conv],
      // The user already sent the prompt before navigating away, so the conversation has a turn.
      messages: {
        'c-img': [{ id: 1, role: 'user', content: 'a glass observatory under an aurora' }]
      },
      jobStatus: {
        id: 'job-1',
        phase: 'running',
        conversationId: 'c-img',
        projectId: null,
        stage: 'generating',
        enhancedPrompt: 'a glass observatory under an aurora',
        progress: { step: 3, total: 20, secPerStep: 1 },
        outputPath: null,
        error: null,
        startedAt: 1,
        finishedAt: null
      }
    })
    renderChat({ conversationId: 'c-img' })

    // The in-flight progress panel (gated on generatingConvs) renders with the live step counter —
    // proving the remount re-derived the whole in-flight UI from main, not a blank screen.
    // Delete the markGenerating(...) call in the reattach observe() → generatingConvs stays empty
    // → this panel never renders → the test goes red (the "generated but UI didn't show it" bug).
    expect(await screen.findByText('Generating image · Step 3 of 20')).toBeTruthy()
  })

  it.each(['send-now', 'stop', 'complete'] as const)(
    'drains a reattached image queue without a surviving sender (%s)',
    async (ending) => {
      const conv = conversation(`unowned-image-${ending}`, 'Reattached image')
      let job: ImageGenerationJobContract = {
        id: 'held-job',
        phase: 'running',
        conversationId: conv.id,
        projectId: null,
        stage: 'generating',
        enhancedPrompt: '',
        progress: null,
        outputPath: null,
        error: null,
        startedAt: 1,
        finishedAt: null
      }
      const urgent = deferred<ImageResult>()
      const queued = deferred<ImageResult>()
      const boundary = installApi({
        active: FULL,
        models: [FULL],
        conversations: [conv],
        jobStatus: job,
        generate: (payload) => (payload.prompt === 'Urgent image' ? urgent.promise : queued.promise)
      })
      window.api.imageGenJobStatus = async () => job
      boundary.cancelImageGen.mockImplementation(() => {
        job = { ...job, phase: 'cancelled' }
        boundary.emitJobState(job)
      })
      const user = userEvent.setup()
      const view = renderChat({ conversationId: conv.id })
      await screen.findByRole('button', { name: 'Stop generating' })
      await openImageComposer(user)
      const composer = screen.getByRole('textbox', { name: 'Message' })
      fireEvent.change(composer, { target: { value: 'Queued image' } })
      fireEvent.keyDown(composer, { key: 'Enter' })
      await screen.findByText('1 queued')
      view.unmount()
      renderChat({ conversationId: conv.id })
      await screen.findByRole('button', { name: 'Stop generating' })
      await screen.findByText('1 queued')
      await openImageComposer(user)
      if (ending === 'complete') {
        job = { ...job, phase: 'succeeded' }
        act(() => boundary.emitJobState(job))
      } else {
        if (ending === 'stop') {
          await user.click(screen.getByRole('button', { name: 'Stop generating' }))
          // Stop pauses what was waiting; it follows the next message.
          await screen.findByText('Paused after Stop')
        }
        const reopened = screen.getByRole('textbox', { name: 'Message' })
        fireEvent.change(reopened, { target: { value: 'Urgent image' } })
        fireEvent.keyDown(reopened, { key: 'Enter', ctrlKey: ending === 'send-now' })
        await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
        expect(boundary.generateImage.mock.calls[0]![0].prompt).toBe('Urgent image')
        urgent.resolve({ dataUrl: 'data:image/png;base64,AAAA', path: '/urgent.png' })
      }
      await waitFor(() =>
        expect(boundary.generateImage).toHaveBeenCalledTimes(ending === 'complete' ? 1 : 2)
      )
      expect(boundary.generateImage.mock.calls.at(-1)![0].prompt).toBe('Queued image')
      queued.resolve({ dataUrl: 'data:image/png;base64,AAAA', path: '/queued.png' })
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Stop generating' })).toBeNull()
      )
      expect(boundary.generateImage.mock.calls.map(([payload]) => payload.prompt)).toEqual(
        ending === 'complete' ? ['Queued image'] : ['Urgent image', 'Queued image']
      )
      expect(screen.queryByText(/\d queued/)).toBeNull()
    }
  )

  it.each(['send-now', 'stop', 'complete'] as const)(
    'completes queued images after native stream restore and remount (%s)',
    async (ending) => {
      const held = deferred<ImageResult>()
      const urgent = deferred<ImageResult>()
      const queued = deferred<ImageResult>()
      const conv = conversation(`c-image-queue-${ending}`, 'Image queue')
      const job: ImageGenerationJobContract = {
        id: 'held-job',
        phase: 'running',
        conversationId: conv.id,
        projectId: null,
        stage: 'generating',
        enhancedPrompt: '',
        progress: null,
        outputPath: null,
        error: null,
        startedAt: 1,
        finishedAt: null
      }
      let snapshot: ImageGenerationJobContract = {
        ...job,
        id: null,
        phase: 'idle',
        conversationId: null,
        stage: null,
        startedAt: null
      }
      let nativeActive = false
      const completed: string[] = []
      const boundary = installApi({
        active: FULL,
        models: [FULL],
        generate: async (payload) => {
          if (nativeActive)
            throw new Error('An image is already generating - please wait for it to finish.')
          nativeActive = true
          snapshot = {
            ...job,
            id: payload.prompt!,
            conversationId: payload.conversationId!,
            phase: 'running',
            stage: 'enhancing',
            startedAt: Date.now(),
            finishedAt: null
          }
          boundary.emitJobState(snapshot)
          try {
            const result = await (payload.prompt === 'Held image'
              ? held.promise
              : payload.prompt === 'Urgent image'
                ? urgent.promise
                : queued.promise)
            completed.push(payload.prompt!)
            snapshot = {
              ...snapshot,
              phase: 'succeeded',
              stage: null,
              outputPath: result.path,
              finishedAt: Date.now()
            }
            boundary.emitJobState(snapshot)
            return result
          } catch (error) {
            snapshot = {
              ...snapshot,
              phase: 'cancelled',
              stage: null,
              error: (error as Error).message,
              finishedAt: Date.now()
            }
            boundary.emitJobState(snapshot)
            nativeActive = false
            // Main releases admission before the rejected invoke reaches the renderer.
            if (payload.prompt === 'Held image')
              await new Promise((resolve) => setTimeout(resolve, 80))
            throw error
          } finally {
            if (snapshot.id === payload.prompt) nativeActive = false
          }
        }
      })
      // Main exposes direct image jobs in the active chat stream registry too.
      // A remount restores this image:<conversation> placeholder through the real code.
      window.api.getActiveRagStreams = vi.fn(async () =>
        snapshot.phase === 'running'
          ? [
              {
                streamId: `image:${snapshot.conversationId}`,
                conversationId: snapshot.conversationId!,
                messageId: 'reserved-image-message',
                content: '',
                reasoning: '',
                reasoningRequested: false,
                phase: 'generating_image' as const
              }
            ]
          : []
      )
      window.api.cancelRag = vi.fn()
      const getSettings = window.api.getSettings
      window.api.getSettings = vi.fn(async () => structuredClone(await getSettings()))
      const user = userEvent.setup()
      const view = renderChat()
      await openImageComposer(user)
      await sendPrompt(user, 'Held image')
      await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
      conv.id = boundary.generateImage.mock.calls[0]![0].conversationId!
      const queuedComposer = screen.getByPlaceholderText(/describe an image to generate/i)
      await user.type(queuedComposer, 'Queued image')
      fireEvent.keyDown(queuedComposer, { key: 'Enter' })
      await screen.findByText('1 queued')
      const queueStore = getChatQueueStore(window.api)
      await queueStore.flush()
      expect((await window.api.getSettings())[CHAT_QUEUE_SETTINGS_KEY]).toEqual({
        [conv.id]: [expect.objectContaining({ text: 'Queued image', mode: 'image' })]
      })
      view.unmount()
      window.api.imageGenJobStatus = async () => snapshot
      // Navigation retains the same IPC bridge/store; it does not reload an old
      // settings snapshot over the queue. The real mount restores native streams.
      renderChat()
      expect(getChatQueueStore(window.api)).toBe(queueStore)
      await screen.findByRole('button', { name: 'Stop generating' })
      await screen.findByText('1 queued')
      await openImageComposer(user)
      boundary.cancelImageGen.mockImplementation(() => {
        snapshot = {
          ...snapshot,
          phase: 'cancelled',
          stage: null,
          progress: null,
          finishedAt: Date.now()
        }
        boundary.emitJobState(snapshot)
        setTimeout(() => held.reject(new Error('Image generation cancelled.')), 5)
      })
      if (ending === 'complete') {
        held.resolve({ dataUrl: 'data:image/png;base64,AAAA', path: '/held.png' })
      } else {
        if (ending === 'stop') {
          await user.click(screen.getByRole('button', { name: 'Stop generating' }))
          await waitFor(() =>
            expect(screen.queryByRole('button', { name: 'Stop generating' })).toBeNull()
          )
        }
        const composer = screen.getByPlaceholderText(/describe an image to generate/i)
        fireEvent.change(composer, { target: { value: 'Urgent image' } })
        fireEvent.keyDown(composer, { key: 'Enter', metaKey: ending === 'send-now' })
        await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(2))
        expect(boundary.generateImage.mock.calls[1]![0].prompt).toBe('Urgent image')
        setTimeout(
          () => urgent.resolve({ dataUrl: 'data:image/png;base64,AAAA', path: '/urgent.png' }),
          160
        )
      }
      await waitFor(() =>
        expect(boundary.generateImage).toHaveBeenCalledTimes(ending === 'complete' ? 2 : 3)
      )
      expect(boundary.generateImage.mock.calls.at(-1)![0].prompt).toBe('Queued image')
      queued.resolve({ dataUrl: 'data:image/png;base64,AAAA', path: '/queued.png' })
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Stop generating' })).toBeNull()
      )
      await waitFor(() =>
        expect(completed).toEqual(
          ending === 'complete' ? ['Held image', 'Queued image'] : ['Urgent image', 'Queued image']
        )
      )
      expect(boundary.generateImage.mock.calls.map(([payload]) => payload.prompt)).toEqual(
        ending === 'complete'
          ? ['Held image', 'Queued image']
          : ['Held image', 'Urgent image', 'Queued image']
      )
      expect(screen.queryByText(/\d queued/)).toBeNull()
      expect(screen.getAllByAltText('Generated')).toHaveLength(completed.length)
      await queueStore.flush()
      const savedQueue = (await window.api.getSettings())[CHAT_QUEUE_SETTINGS_KEY] as Record<
        string,
        unknown[]
      >
      expect(savedQueue[conv.id] ?? []).toEqual([])
    }
  )

  it('shows finalization instead of a zero-second estimate after the last sampling step', async () => {
    const conv: TestConversation = {
      id: 'c-finalizing',
      title: 'Final image',
      project_id: null,
      created_at: '2026-07-17T00:00:00.000Z',
      updated_at: '2026-07-17T00:00:00.000Z',
      message_count: 0
    }
    installApi({
      active: QWEN,
      models: [QWEN],
      conversations: [conv],
      messages: {
        'c-finalizing': [{ id: 1, role: 'user', content: 'finish this image' }]
      },
      jobStatus: {
        id: 'job-finalizing',
        phase: 'running',
        conversationId: 'c-finalizing',
        projectId: null,
        stage: 'generating',
        enhancedPrompt: 'finish this image',
        progress: {
          step: 5,
          total: 5,
          secPerStep: 12,
          preview: 'data:image/png;base64,LATENT'
        },
        outputPath: null,
        error: null,
        startedAt: 1,
        finishedAt: null
      }
    })

    renderChat({ conversationId: 'c-finalizing' })

    expect(await screen.findByText('Finalizing image…')).toBeTruthy()
    expect(screen.queryByText(/0s left/)).toBeNull()
    expect(screen.getByAltText('forming').className).toContain('grayscale')
  })

  it('picking a different model in the dropdown routes through setActiveModalModel and reaches the payload', async () => {
    const user = userEvent.setup()
    const { generateImage, setActiveModalModel } = installApi({
      active: FULL,
      models: [FULL, FEW_STEP]
    })
    renderChat()
    await openImageComposer(user)

    const modelSelect = await screen.findByRole('combobox', { name: 'Model' }, { timeout: 3000 })
    expect(modelSelect.textContent).toContain(modelDisplayName(FULL))
    // Switch to the few-step model through the real select, as a keyboard user would.
    await chooseOption(user, modelSelect, modelDisplayName('sdxl-lightning') ?? 'sdxl-lightning')

    // Divergence fix: the dropdown MUST write through the same owner as the
    // Active-models panel, or the two silently disagree on which model runs.
    await waitFor(() => expect(setActiveModalModel).toHaveBeenCalledWith('image', FEW_STEP, 'chat'))

    await sendPrompt(user, 'a mountain lake')
    await waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1))
    const payload = generateImage.mock.calls[0]![0] as GenPayload
    expect(payload.model).toBe(FEW_STEP)
    // Switching to the few-step model with no user override resolves to THAT model's
    // default (10), not a leftover value — proving the [imgModel] effect re-resolves.
    expect(payload.steps).toBe(10)
  })

  it('keeps a seed whose save failed and writes it when the composer closes (item 38)', async () => {
    installApi({ active: FULL, models: [FULL], refuseFirstSaveOf: ['imgSeed'] })
    const user = userEvent.setup()
    const chat = renderChat()
    await openImageComposer(user)
    const seedInput = screen.getByLabelText('Seed') as HTMLInputElement
    seedInput.focus()
    await user.type(seedInput, '777', { skipClick: true })
    // The save after the typing pause is refused by the settings store.
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)))

    chat.unmount()

    const api = (
      window as unknown as { api: { getSettings: () => Promise<Record<string, unknown>> } }
    ).api
    await waitFor(async () => expect((await api.getSettings()).imgSeed).toBe('777'))
  })

  // A long journey (two mounts, every setting typed in): about 4.5 s alone, so it gets the 30 s
  // CI allows under the coverage gate rather than 15 s, which a loaded parallel run can exceed.
  it('applies every existing image setting at the native boundary and reloads persisted values (#64)', async () => {
    const boundary = installApi({ active: FULL, models: [FULL, FEW_STEP] })
    const firstUser = userEvent.setup()
    const firstMount = renderChat()
    await openImageComposer(firstUser)

    const modelSelect = screen.getByRole('combobox', { name: 'Model' })
    await chooseOption(
      firstUser,
      modelSelect,
      modelDisplayName('sdxl-lightning') ?? 'sdxl-lightning'
    )
    await waitFor(() =>
      expect(boundary.setActiveModalModel).toHaveBeenLastCalledWith('image', FEW_STEP, 'chat')
    )
    await chooseOption(firstUser, modelSelect, modelDisplayName(FULL) ?? FULL)
    await waitFor(() =>
      expect(boundary.setActiveModalModel).toHaveBeenLastCalledWith('image', FULL, 'chat')
    )

    const sizes = screen.getByRole('radiogroup', { name: 'Size' })
    await firstUser.click(within(sizes).getByRole('radio', { name: '768' }))
    await setSteps(firstUser, 17)
    await slideTo(firstUser, screen.getByRole('slider', { name: 'Guidance' }), 5.5, 0.5)
    const seedInput = screen.getByLabelText('Seed') as HTMLInputElement
    seedInput.focus()
    await firstUser.type(seedInput, '4242', { skipClick: true })
    const negativePrompt = screen.getByPlaceholderText('Negative prompt') as HTMLInputElement
    negativePrompt.focus()
    await firstUser.type(negativePrompt, 'blurry, watermark', { skipClick: true })
    await sendPrompt(firstUser, 'a glass observatory under an aurora')

    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
    expect(boundary.generateImage.mock.calls[0]![0]).toMatchObject({
      prompt: 'a glass observatory under an aurora',
      negativePrompt: 'blurry, watermark',
      model: FULL,
      width: 768,
      height: 768,
      steps: 17,
      cfgScale: 5.5,
      seed: 4242
    })
    expect(await screen.findByAltText('Generated')).toBeTruthy()
    expect(screen.getByLabelText('Image generation metadata').textContent).toContain(
      '768 × 768 · 17 steps · CFG 5.5 · seed 4242'
    )

    // The component persists per-model size/steps plus the global seed. A fresh
    // render must hydrate those controls and send the same values without editing.
    firstMount.unmount()
    boundary.generateImage.mockClear()
    const secondUser = userEvent.setup()
    renderChat()
    await openImageComposer(secondUser)

    expect(screen.getByRole('combobox', { name: 'Model' }).textContent).toContain(
      modelDisplayName(FULL)
    )
    expect(
      within(screen.getByRole('radiogroup', { name: 'Size' }))
        .getByRole('radio', { name: '768' })
        .getAttribute('aria-checked')
    ).toBe('true')
    expect(stepsSlider().getAttribute('aria-valuenow')).toBe('17')
    expect(screen.getByRole('slider', { name: 'Guidance' }).getAttribute('aria-valuenow')).toBe(
      '5.5'
    )
    expect((screen.getByLabelText('Seed') as HTMLInputElement).value).toBe('4242')
    expect((screen.getByPlaceholderText('Negative prompt') as HTMLInputElement).value).toBe(
      'blurry, watermark'
    )

    await sendPrompt(secondUser, 'a second observatory')
    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
    expect(boundary.generateImage.mock.calls[0]![0]).toMatchObject({
      prompt: 'a second observatory',
      negativePrompt: 'blurry, watermark',
      model: FULL,
      width: 768,
      height: 768,
      steps: 17,
      cfgScale: 5.5,
      seed: 4242
    })
  }, 30_000)

  it('generates at a custom width × height and keeps it for the next visit', async () => {
    const boundary = installApi({ active: FULL, models: [FULL] })
    const user = userEvent.setup()
    const first = renderChat()
    await openImageComposer(user)

    const sizes = screen.getByRole('radiogroup', { name: 'Size' })
    await user.click(within(sizes).getByRole('radio', { name: 'Custom' }))
    const width = screen.getByLabelText('Image width')
    await user.clear(width)
    await user.type(width, '1200{Enter}')
    const height = screen.getByLabelText('Image height')
    await user.clear(height)
    await user.type(height, '832{Enter}')
    expect((width as HTMLInputElement).value).toBe('1216')
    await sendPrompt(user, 'a wide desert road at dusk')

    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
    expect(boundary.generateImage.mock.calls[0]![0]).toMatchObject({ width: 1216, height: 832 })

    first.unmount()
    const nextUser = userEvent.setup()
    renderChat()
    await openImageComposer(nextUser)
    expect(
      within(screen.getByRole('radiogroup', { name: 'Size' }))
        .getByRole('radio', { name: 'Custom' })
        .getAttribute('aria-checked')
    ).toBe('true')
    expect((screen.getByLabelText('Image height') as HTMLInputElement).value).toBe('832')
  })
})

// Send a message in the DEFAULT chat composer (not image mode).
async function sendChat(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
  const textarea = await screen.findByPlaceholderText(/ask anything/i, {}, { timeout: 3000 })
  ;(textarea as HTMLTextAreaElement).focus()
  await user.type(textarea, text, { skipClick: true })
  await user.click(screen.getByRole('button', { name: /^send$/i }))
}

async function openLatestCompletedWork(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const toggle = (await screen.findAllByRole('button', { name: 'Work done' })).at(-1)
  if (toggle?.getAttribute('aria-expanded') === 'false') await user.click(toggle)
}

// Bug 4 (root of the image-gen-as-tool bug): the renderer's keyword auto-route and
// the agent's tool decision both decided "is this an image request?" for the same
// turn. With tools on, "draw ..." was hijacked by the renderer's direct generate,
// so the generate_image TOOL never ran. The terminal artifacts: which IPC the turn
// actually crosses on (toolChat = agent path, generateImage = direct route).
describe('<MemoryChat/> chat mode — a typed ask for a picture or a clip goes straight to it', () => {
  beforeEach(() => {
    cleanup()
    vi.clearAllMocks()
    clearRegisteredHooks()
    ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  })

  it('with tools ON, a "draw ..." turn goes to the agent (toolChat), NOT the renderer direct-generate', async () => {
    const user = userEvent.setup()
    const { generateImage, toolChat } = installApi({
      active: FULL,
      models: [FULL],
      isPro: true
    })
    renderChat()

    const assistant = screen.getByRole('button', { name: 'Assistant' })
    await user.click(assistant)
    expect(assistant.getAttribute('aria-pressed')).toBe('true')
    await sendChat(user, 'draw a dog')

    // The turn crossed on the agentic path...
    await waitFor(() => expect(toolChat).toHaveBeenCalledTimes(1))
    // ...and the renderer did NOT pre-decide + fire a direct image generation.
    expect(generateImage).not.toHaveBeenCalled()
    expect(assistant.getAttribute('aria-pressed')).toBe('false')
  })

  it('with tools OFF, an ask for a picture renders it at once, with Enhance as the person set it', async () => {
    const user = userEvent.setup()
    const { generateImage, toolChat } = installApi({ active: FULL, models: [FULL] })
    renderChat()

    await sendChat(user, 'draw a red fox in snow')

    await waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1))
    expect(generateImage.mock.calls[0]![0]).toMatchObject({
      prompt: 'a red fox in snow',
      // Routing skips the chat model; Enhance stays the person's own setting (on by default).
      enhancePrompt: true
    })
    expect(toolChat).not.toHaveBeenCalled()
  })

  it('Images, Video, Voice and Assistant switched off leave the composer, and "draw ..." is answered in text', async () => {
    const user = userEvent.setup()
    const { generateImage, toolChat } = installApi({ active: FULL, models: [FULL], isPro: true })
    renderChat()
    await user.click(await screen.findByRole('button', { name: 'Image' }))
    expect(screen.getByRole('button', { name: 'Assistant' })).toBeTruthy()

    act(() =>
      saveFeatureSwitches({
        ...DEFAULT_FEATURE_SWITCHES,
        images: false,
        video: false,
        voiceMode: false,
        assistant: false
      })
    )
    for (const name of ['Image', 'Video', 'Assistant'])
      expect(screen.queryByRole('button', { name })).toBeNull()

    await sendChat(user, 'draw a red fox in snow')
    await waitFor(() => expect(toolChat).toHaveBeenCalledTimes(1))
    expect(generateImage).not.toHaveBeenCalled()
  })

  it('a question about images, or an HTML task that says "render", still goes to the model', async () => {
    const user = userEvent.setup()
    const { generateImage, toolChat } = installApi({ active: FULL, models: [FULL] })
    renderChat()

    await sendChat(user, 'How do I make an image smaller?')
    await waitFor(() => expect(toolChat).toHaveBeenCalledTimes(1))
    await sendChat(user, 'Create a 3D starfield in a single HTML file. Render hundreds of stars')
    await waitFor(() => expect(toolChat).toHaveBeenCalledTimes(2))
    expect(generateImage).not.toHaveBeenCalled()
  })

  it('an ask for a video starts a clip without a chat turn, and keeps the video Enhance setting', async () => {
    const user = userEvent.setup()
    const { generateImage, toolChat } = installApi({ active: FULL, models: [FULL], isPro: true })
    // Pro's video controller is the boundary core calls; it owns the engine.
    const state = { available: true, startImage: false, job: null }
    const generate = vi.fn<ChatVideoController['generate']>(async () => ({
      path: '/videos/lighthouse.mp4',
      prompt: 'Create a video of a lighthouse at night',
      negativePrompt: '',
      steps: 8,
      guidance: 5,
      seed: 1,
      syncId: 'video-sync-1',
      width: 832,
      height: 480,
      durationSeconds: 2,
      fps: 16,
      frames: 33,
      model: 'wan2.1-t2v-1.3b',
      durationMs: 1000,
      messageId: 'stored-video-reply'
    }))
    const controller: ChatVideoController = {
      getState: () => state,
      subscribe: () => () => {},
      refresh: () => {},
      generate,
      cancel: async () => true,
      acknowledge: async () => true,
      onConversationUpdated: () => () => {}
    }
    registerHook(CHAT_VIDEO_HOOK, () => controller)
    renderChat()

    await sendChat(user, 'Create a video of a lighthouse at night')

    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
    expect(generate.mock.calls[0]![0]).toMatchObject({
      prompt: 'Create a video of a lighthouse at night',
      storeReply: true
    })
    // No override: the engine applies the person's "Enhance video prompts" setting.
    expect(generate.mock.calls[0]![0]).not.toHaveProperty('enhancePrompt')
    expect(toolChat).not.toHaveBeenCalled()
    expect(generateImage).not.toHaveBeenCalled()
  })

  it('without a video model (the free build), an ask for a video stays a chat turn', async () => {
    const user = userEvent.setup()
    const { generateImage, toolChat } = installApi({ active: FULL, models: [FULL] })
    renderChat()

    await sendChat(user, 'Create a video of a lighthouse at night')

    await waitFor(() => expect(toolChat).toHaveBeenCalledTimes(1))
    expect(generateImage).not.toHaveBeenCalled()
  })

  it('keeps the image tool timeline visible while deferred generation is running', async () => {
    const image = deferred<ImageResult>()
    installApi({
      active: FULL,
      models: [FULL],
      isPro: true,
      toolResult: {
        answer: 'Image generation started.',
        toolCalls: [{ name: 'generate_image', result: 'Image generation started' }],
        unified: [],
        imageRequests: [{ prompt: 'a red Ferrari in a studio' }]
      },
      generate: () => image.promise
    })
    const user = userEvent.setup()
    renderChat()

    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await sendChat(user, 'draw a Ferrari')

    expect(await screen.findByRole('button', { name: 'Generating image, running' })).toBeTruthy()
    expect(screen.getByText('Preparing image…')).toBeTruthy()
    expect(screen.getByText('Image generation started.')).toBeTruthy()

    image.resolve({
      dataUrl: 'data:image/png;base64,FERRARI',
      path: '/generated/ferrari.png',
      prompt: 'a red Ferrari in a studio'
    })
    expect(await screen.findByAltText('Generated')).toBeTruthy()
    await openLatestCompletedWork(user)
    expect(screen.getByRole('button', { name: 'Generated image, complete' })).toBeTruthy()
  })

  it('passes the selected init image through a God image-tool turn', async () => {
    const boundary = installApi({
      active: QWEN,
      models: [QWEN],
      isPro: true,
      toolResult: {
        answer: 'The image has been edited.',
        toolCalls: [{ name: 'generate_image', result: 'Image generation started' }],
        unified: [],
        imageRequests: [{ prompt: 'Keep the diagram and use generic labels' }]
      }
    })
    const user = userEvent.setup()
    renderChat()

    await openImageComposer(user)
    await user.click(screen.getByRole('button', { name: /init image/i }))
    await screen.findByText('reference.png')
    await user.click(screen.getByRole('button', { name: /^image$/i }))
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await sendChat(user, 'Make the model labels generic')

    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
    expect(boundary.generateImage.mock.calls[0]![0]).toMatchObject({
      initImage: '/kept/reference.png',
      prompt: 'Keep the diagram and use generic labels'
    })
  })

  it('opens the comic reader before its first page and keeps prompt enhancement disabled', async () => {
    const image = deferred<ImageResult>()
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      isPro: true,
      toolResult: {
        answer: 'The comic plan is ready.',
        toolCalls: [{ name: 'generate_image', result: 'Image generation started' }],
        unified: [],
        imageRequests: [
          {
            prompt:
              'BOOK TITLE: Local Light\nPAGE STORY: Mac sees the grid.\nILLUSTRATION: Page 1, finished comic page.',
            enhancePrompt: false
          }
        ]
      },
      generate: () => image.promise
    })
    const user = userEvent.setup()
    renderChat()

    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await sendChat(
      user,
      '<!-- offgrid-action:comic-book -->\nQ: Story brief\nA: Mac builds local AI.\nQ: Story length\nA: 10 distinct images'
    )

    expect(
      await screen.findByRole('button', { name: /^(Mac builds local AI|Local Light)$/ })
    ).toBeTruthy()
    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
    expect(boundary.generateImage.mock.calls[0]![0]).toMatchObject({
      prompt: 'Page 1, finished comic page.',
      enhancePrompt: false
    })

    image.resolve({
      dataUrl: 'data:image/png;base64,PAGE1',
      path: '/generated/page-1.png',
      prompt: 'Page 1, finished comic page.'
    })
    await waitFor(() =>
      expect(boundary.updateRagMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.stringContaining('Comic book reader: 1 of 10 pages ready.'),
        expect.objectContaining({
          toolCalls: [expect.objectContaining({ name: 'generate_image', status: 'completed' })]
        })
      )
    )
    await openLatestCompletedWork(user)
    expect(screen.getByRole('button', { name: 'Generated image, complete' })).toBeTruthy()
  })

  it('generates, associates, and renders one distinct image for every completed image tool call', async () => {
    const outputs = [
      {
        dataUrl: 'data:image/png;base64,FIRST',
        path: '/generated/first.png',
        syncId: 'image-sync-first',
        seed: 101,
        model: FULL,
        prompt: 'first scene',
        width: 768,
        height: 768,
        steps: 17,
        cfgScale: 5.5,
        computeBackend: 'Vulkan',
        durationMs: 117_600
      },
      {
        dataUrl: 'data:image/png;base64,SECOND',
        path: '/generated/second.png',
        syncId: 'image-sync-second',
        seed: 202,
        model: FULL,
        prompt: 'second scene',
        width: 768,
        height: 768,
        steps: 17,
        cfgScale: 5.5,
        computeBackend: 'Vulkan',
        durationMs: 90_000
      }
    ]
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      isPro: true,
      settings: { showGenerationDetails: true },
      toolResult: {
        answer: 'चित्रण प्रक्रिया शुरू हो गई है – यह चैट में दिखाई देगा।',
        toolCalls: [
          { name: 'generate_image', result: 'Image generation started' },
          { name: 'generate_image', result: 'Image generation started' }
        ],
        unified: [],
        imageRequests: [{ prompt: 'first scene' }, { prompt: 'second scene' }],
        metrics: { decodeTokensPerSecond: 42.5, completionTokens: 64 }
      },
      generate: async () => outputs.shift()!
    })
    const user = userEvent.setup()
    renderChat()

    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await sendChat(user, 'make two different scenes')

    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(2))
    expect(boundary.generateImage.mock.calls.map(([payload]) => payload.prompt)).toEqual([
      'first scene',
      'second scene'
    ])
    const generated = await screen.findAllByAltText('Generated')
    expect(generated.map((image) => image.getAttribute('src'))).toEqual([
      'data:image/png;base64,FIRST',
      'data:image/png;base64,SECOND'
    ])
    expect(
      screen.getAllByLabelText('Image generation metadata').map((metadata) => metadata.textContent)
    ).toEqual([
      `768 × 768 · 17 steps · CFG 5.5 · seed 101 · ${modelDisplayName(FULL)}`,
      `768 × 768 · 17 steps · CFG 5.5 · seed 202 · ${modelDisplayName(FULL)}`
    ])
    expect(screen.getByText('चित्रण प्रक्रिया शुरू हो गई है – यह चैट में दिखाई देगा।')).toBeTruthy()
    const generationDetails = screen.getAllByRole('button', { name: 'Generation details' })
    expect(generationDetails).toHaveLength(1)
    await user.click(generationDetails[0]!)
    expect(screen.getAllByTestId('generation-metrics')[0]!.textContent).toContain('Vulkan')
    expect(screen.getAllByTestId('generation-metrics')[0]!.textContent).toContain('90.0s total')
    act(() => {
      boundary.emitIncomingFiles([
        {
          syncId: 'image-sync-first',
          messageId: 'stored-message-2',
          name: 'first.png',
          fileSize: 10,
          mimeType: 'image/png',
          kind: 'generated-image'
        }
      ])
    })
    expect(screen.queryByTestId('incoming-shared-file')).toBeNull()

    const persistedImages = boundary.addRagMessage.mock.calls.filter(
      ([, role, , context]) =>
        role === 'assistant' && !!(context as { imageRef?: unknown })?.imageRef
    )
    expect(persistedImages).toHaveLength(2)
    expect(
      persistedImages.map(([, , , context]) => (context as { imageRef: unknown }).imageRef)
    ).toEqual([
      { id: 'image-sync-first', path: '/generated/first.png' },
      { id: 'image-sync-second', path: '/generated/second.png' }
    ])
    expect(
      boundary.imageGenConversationPersisted.mock.calls.map(([, messageId]) => messageId)
    ).toEqual(['stored-message-2', 'stored-message-3'])

    await user.click(screen.getByRole('button', { name: 'Gallery' }))
    expect(await screen.findByRole('button', { name: /^images 2$/i })).toBeTruthy()
    expect(screen.getByAltText('first.png')).toBeTruthy()
    expect(screen.getByAltText('second.png')).toBeTruthy()
  })
})

function conversation(id: string, title: string): TestConversation {
  return {
    id,
    title,
    project_id: null,
    created_at: '2026-07-17T00:00:00.000Z',
    updated_at: '2026-07-17T00:00:00.000Z',
    message_count: 0
  }
}

function imageInput(): HTMLInputElement {
  const input = document.querySelector('input[type="file"][accept="image/*"]')
  if (!(input instanceof HTMLInputElement)) throw new Error('image attachment input not found')
  return input
}

describe('<MemoryChat/> image and vision release journeys', () => {
  beforeEach(() => {
    cleanup()
    vi.clearAllMocks()
    ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:attachment-preview')
    })
    Object.defineProperty(File.prototype, 'arrayBuffer', {
      configurable: true,
      value: async () => new ArrayBuffer(8)
    })
  })

  it('renders a synced image attachment inline and opens the existing lightbox', async () => {
    const conv = conversation('c-synced-image', 'Synced image')
    installApi({
      active: FULL,
      models: [FULL],
      conversations: [conv],
      messages: {
        [conv.id]: [
          {
            uuid: 'message-image-1',
            role: 'assistant',
            content: 'Generated image for: "Draw a dog"',
            context: JSON.stringify({
              attachments: [
                {
                  id: 'image-1',
                  name: 'dog.png',
                  kind: 'image',
                  path: '/received/dog.png'
                }
              ]
            })
          }
        ]
      }
    })
    const user = userEvent.setup()
    renderChat({ conversationId: conv.id })

    const image = await screen.findByAltText('dog.png')
    expect(image.getAttribute('src')).toBe('ogcapture:///received/dog.png')
    expect(screen.queryByText('image')).toBeNull()

    await user.click(image)
    // A picture the user sent is shown under its own name, not as one Off Grid generated.
    const viewer = screen.getByRole('dialog', { name: 'dog.png' })
    expect(within(viewer).getByAltText('dog.png').getAttribute('src')).toBe(
      'ogcapture:///received/dog.png'
    )
  })

  it('draws a picture sent with a message across the full width of its bubble', async () => {
    const conv = conversation('c-sent-picture', 'What is in this image?')
    installApi({
      active: FULL,
      models: [FULL],
      conversations: [conv],
      messages: {
        [conv.id]: [
          {
            uuid: 'message-picture-1',
            role: 'user',
            content: 'What is in this image? One sentence.',
            context: JSON.stringify({
              attachments: [
                { id: 'photo-1', name: 'lighthouse.jpg', kind: 'image', path: '/received/l.jpg' },
                { id: 'photo-2', name: 'harbour.jpg', kind: 'image', path: '/received/h.jpg' }
              ]
            })
          }
        ]
      }
    })
    renderChat({ conversationId: conv.id })

    // Each picture fills its own line of the bubble, never a thumbnail beside the words.
    for (const name of ['lighthouse.jpg', 'harbour.jpg']) {
      const picture = await screen.findByAltText(name)
      expect(picture.className).toContain('w-full')
      expect(picture.className).not.toContain('size-24')
      expect(picture.closest('button')?.className).toContain('w-full')
      expect(picture.closest('button')?.parentElement?.className).toContain('basis-full')
    }
    expect(screen.getByText('What is in this image? One sentence.')).toBeTruthy()
  })

  it('says a chat from another device is still arriving until its message lands', async () => {
    const conv = conversation('c-arriving', 'a single red ball on a plain white table')
    const api = installApi({
      active: FULL,
      models: [FULL],
      isPro: true,
      conversations: [conv],
      messages: { [conv.id]: [] }
    })
    renderChat({ conversationId: conv.id })
    expect(await screen.findByTestId('chat-empty-hero')).toBeTruthy()

    // The title came across; the picture is announced for a message that has not landed here yet.
    act(() => {
      api.emitIncomingFiles([
        {
          syncId: 'sync-red-ball',
          conversationId: conv.id,
          messageId: 'message-red-ball',
          name: 'red-ball.png',
          fileSize: 10,
          mimeType: 'image/png',
          kind: 'image'
        },
        {
          syncId: 'sync-other-chat',
          conversationId: 'c-some-other-chat',
          messageId: 'message-elsewhere',
          name: 'elsewhere.png',
          fileSize: 10,
          mimeType: 'image/png',
          kind: 'image'
        }
      ])
    })
    const arriving = await screen.findByTestId('arriving-from-peer')
    expect(within(arriving).getByText('Still arriving from your other device')).toBeTruthy()
    expect(within(arriving).getByText('red-ball.png')).toBeTruthy()
    expect(screen.queryByText('elsewhere.png')).toBeNull()
    expect(screen.queryByTestId('chat-empty-hero')).toBeNull()

    // The message lands: the chat shows it, and the file's wait moves under it.
    api.storeMessage(conv.id, {
      uuid: 'message-red-ball',
      role: 'user',
      content: 'a single red ball on a plain white table, photo'
    })
    act(() => api.emitConversationUpdated(conv.id))
    expect(await screen.findByText('a single red ball on a plain white table, photo')).toBeTruthy()
    await waitFor(() => expect(screen.queryByTestId('arriving-from-peer')).toBeNull())

    // The bytes land too: nothing is waiting any more.
    act(() => api.emitIncomingFiles([]))
    await waitFor(() => expect(screen.queryByTestId('incoming-shared-file')).toBeNull())
  })

  it('shows live progress, renders one generated image, and opens and saves it (#61, #67)', async () => {
    const turn = deferred<ImageResult>()
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      generate: () => turn.promise
    })
    const user = userEvent.setup()
    renderChat()

    await openImageComposer(user)
    await sendPrompt(user, 'a lighthouse during a winter storm')
    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))

    const conversationId = boundary.generateImage.mock.calls[0]![0].conversationId!
    act(() => {
      boundary.emitJobState({
        id: 'live-image-job',
        phase: 'running',
        conversationId,
        projectId: null,
        stage: 'enhancing',
        enhancedPrompt: 'A cinematic lighthouse in a fierce',
        progress: null,
        outputPath: null,
        error: null,
        startedAt: 1,
        finishedAt: null
      })
    })
    expect(await screen.findByText('A cinematic lighthouse in a fierce')).toBeTruthy()
    expect(screen.getByText('Enhancing prompt…')).toBeTruthy()

    act(() => {
      boundary.emitProgress({ phase: 'sampling', step: 4, total: 10, secPerStep: 0.5 })
    })
    const progressLabel = await screen.findByText('Generating image · Step 4 of 10')
    const progressColumn = progressLabel.closest('.max-w-2xl')
    expect(progressColumn?.className).toContain('w-full')
    expect(progressColumn?.className).toContain('max-w-2xl')

    const enhancedPrompt =
      'A cinematic lighthouse in a fierce winter storm, dramatic waves, cold blue light'
    turn.resolve({
      dataUrl: 'data:image/png;base64,AAAA',
      path: '/generated/lighthouse.png',
      prompt: enhancedPrompt
    })
    const generated = await screen.findByAltText('Generated')
    const caption = await screen.findByText('Generated for: a lighthouse during a winter storm')
    await openLatestCompletedWork(user)
    const disclosure = await screen.findByRole('button', { name: /enhanced prompt/i })
    expect(screen.getAllByAltText('Generated')).toHaveLength(1)
    expect(generated.className).toContain('w-full')
    expect(generated.closest('button')?.className).toContain('w-full')
    expect(generated.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0
    )
    await user.click(disclosure)
    expect(screen.getByText(enhancedPrompt)).toBeTruthy()
    expect(boundary.addRagMessage).toHaveBeenCalledWith(
      expect.any(String),
      'assistant',
      expect.stringContaining(`__LABEL:Enhanced prompt__\n${enhancedPrompt}`),
      expect.any(Object)
    )

    await user.click(generated)
    expect(screen.getByRole('dialog', { name: 'Generated image' })).toBeTruthy()
    expect(screen.getByTestId('side-panel-layer')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() =>
      expect(boundary.exportGeneratedImage).toHaveBeenCalledWith(
        '/generated/lighthouse.png',
        'lighthouse.png'
      )
    )
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'Generated image' })).toBeNull()
  })

  it('runs the same refused request only after explicit RAM override without remounting (#66)', async () => {
    const guardMessage =
      'Not enough memory to run oversized-image.safetensors (~14.0GB resident) on this 16GB machine. Pick a lighter image model (e.g. SDXL-Lightning or SD 1.5) in the image options.'
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      generate: async (payload) => {
        if (!payload.allowUnsafeMemoryOverride) {
          throw new Error(
            `Error invoking remote method: Error: ${imageMemoryGuardErrorMessage(guardMessage)}`
          )
        }
        return {
          dataUrl: 'data:image/png;base64,AAAA',
          path: '/generated/safe-follow-up.png'
        }
      }
    })
    const user = userEvent.setup()
    renderChat()

    await openImageComposer(user)
    await sendPrompt(user, 'an oversized image request')

    expect(await screen.findByText(guardMessage)).toBeTruthy()
    expect(screen.queryByAltText('Generated')).toBeNull()
    const firstPayload = boundary.generateImage.mock.calls[0]![0]
    expect(firstPayload.allowUnsafeMemoryOverride).toBeUndefined()
    const promptOccurrencesBeforeRetry = screen.getAllByText('an oversized image request').length

    await user.click(screen.getByRole('button', { name: 'Run anyway' }))

    expect(await screen.findByAltText('Generated')).toBeTruthy()
    expect(boundary.generateImage).toHaveBeenCalledTimes(2)
    expect(boundary.generateImage.mock.calls[1]![0]).toEqual({
      ...firstPayload,
      allowUnsafeMemoryOverride: true
    })
    expect(screen.getAllByText('an oversized image request')).toHaveLength(
      promptOccurrencesBeforeRetry
    )
    expect(screen.getByText(guardMessage)).toBeTruthy()
  })

  it('keeps image progress and cancellation scoped to the conversation that owns the job (#62)', async () => {
    const turn = deferred<ImageResult>()
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      conversations: [
        conversation('conversation-a', 'Conversation A'),
        conversation('conversation-b', 'Conversation B')
      ],
      generate: () => turn.promise
    })
    const user = userEvent.setup()
    const chat = renderChat({ conversationId: 'conversation-a' })
    await waitFor(() => expect(boundary.getRagMessages).toHaveBeenCalledWith('conversation-a'))

    await openImageComposer(user)
    await sendPrompt(user, 'a quiet forest')
    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
    expect(boundary.generateImage.mock.calls[0]![0].conversationId).toBe('conversation-a')
    act(() => {
      boundary.emitProgress({ phase: 'sampling', step: 2, total: 8, secPerStep: 1 })
    })
    expect(await screen.findByText('Generating image · Step 2 of 8')).toBeTruthy()
    chat.rerender(
      <TooltipProvider>
        <MemoryChat openTarget={{ conversationId: 'conversation-b' }} />
      </TooltipProvider>
    )
    await waitFor(() => expect(screen.queryByText('Generating image · Step 2 of 8')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(boundary.cancelImageGen).not.toHaveBeenCalled()

    chat.rerender(
      <TooltipProvider>
        <MemoryChat openTarget={{ conversationId: 'conversation-a' }} />
      </TooltipProvider>
    )
    expect(
      // Stop is an icon button: its accessible name is its aria-label.
      screen
        .queryAllByRole('button', { name: /stop/i })
        .map((button) => button.getAttribute('aria-label'))
    ).toEqual(['Stop'])
    await user.click(screen.getByRole('button', { name: 'Stop' }))
    expect(boundary.cancelImageGen).toHaveBeenCalledTimes(1)
    turn.reject(new Error('cancelled'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull())
  })

  it('closes a cancelled picture, so the next question is not answered with the picture', async () => {
    const turn = deferred<ImageResult>()
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      conversations: [conversation('conversation-a', 'Conversation A')],
      generate: () => turn.promise
    })
    const user = userEvent.setup()
    renderChat({ conversationId: 'conversation-a' })
    await waitFor(() => expect(boundary.getRagMessages).toHaveBeenCalledWith('conversation-a'))
    const ask = (text: string): void => {
      const composer = screen.getByPlaceholderText(/ask anything/i)
      fireEvent.change(composer, { target: { value: text } })
      fireEvent.keyDown(composer, { key: 'Enter' })
    }

    await waitFor(() => expect(screen.getByPlaceholderText(/ask anything/i)).toBeTruthy())
    ask('Draw a blue boat')
    await waitFor(() => expect(boundary.generateImage).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: /^stop/i }))
    turn.reject(new Error('Image generation cancelled.'))
    await waitFor(() =>
      expect(boundary.addRagMessage).toHaveBeenCalledWith(
        'conversation-a',
        'assistant',
        '',
        expect.objectContaining({ status: 'cancelled' })
      )
    )

    ask('Name one colour. One word.')
    await waitFor(() => expect(boundary.toolChat).toHaveBeenCalledTimes(1))
    const history = boundary.toolChat.mock.calls[0]!.find(Array.isArray) as { role: string }[]
    expect(history.map((entry) => entry.role)).toEqual(['user', 'assistant'])
    expect(history[1]).toMatchObject({ content: STOPPED_REPLY })
  })

  it('sends a ready image through the vision path and preserves the typed question (#68)', async () => {
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      chatVision: true,
      ragAnswer: 'The image contains a red bicycle beside a stone wall.'
    })
    const user = userEvent.setup()
    renderChat()

    await user.upload(imageInput(), new File(['png'], 'bicycle.png', { type: 'image/png' }))
    expect(await screen.findByText('bicycle.png')).toBeTruthy()
    await sendChat(user, 'What is in this image?')

    expect(
      await screen.findByText('The image contains a red bicycle beside a stone wall.')
    ).toBeTruthy()
    expect(screen.getAllByText('What is in this image?').length).toBeGreaterThan(0)
    const toolArgs = boundary.toolChat.mock.calls[0]!
    expect(toolArgs[0]).toBe('What is in this image?')
    expect((toolArgs[2] as { images: string[] }).images).toEqual(['/uploads/bicycle.png'])
  })

  it('keeps an idle Chat event-driven and does not write hydrated preferences back', async () => {
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      chatVision: true,
      settings: {
        composerToolsOn: true,
        composerThinking: true,
        imgSeed: '42',
        enhanceImagePrompts: false
      }
    })
    renderChat()

    await waitFor(() => expect(boundary.chatVisionAvailable).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(boundary.saveSetting).not.toHaveBeenCalled()

    invalidateLlmSettings()
    await waitFor(() => expect(boundary.chatVisionAvailable).toHaveBeenCalledTimes(2))
    expect(boundary.saveSetting).not.toHaveBeenCalled()
  })

  it('takes photos as soon as a model that reads them is chosen outside the window', async () => {
    const boundary = installApi({ active: FULL, models: [FULL], chatVision: false })
    let chosenElsewhere = (): void => {}
    Object.assign(window.api, {
      onChatModelChanged: (listener: () => void) => {
        chosenElsewhere = listener
        return () => {}
      }
    })
    followChatModel()
    const user = userEvent.setup({ applyAccept: false })
    const { container } = renderChat()
    await waitFor(() => expect(boundary.chatVisionAvailable).toHaveBeenCalledTimes(1))
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
    const photo = new File(['x'], 'photo.png', { type: 'image/png' })
    await user.upload(input, photo)
    expect(await screen.findByText(/This model can't read images/)).toBeTruthy()

    boundary.chatVisionAvailable.mockResolvedValue(true)
    act(() => chosenElsewhere())
    await waitFor(() => expect(screen.queryByText(/This model can't read images/)).toBeNull())
    await user.upload(input, photo)
    await waitFor(() => expect(boundary.chatVisionAvailable).toHaveBeenCalledTimes(2))
    expect(screen.queryByText(/This model can't read images/)).toBeNull()
  })

  it('persists a composer preference only after the user changes it', async () => {
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      settings: { composerThinking: true }
    })
    const user = userEvent.setup()
    renderChat()

    await waitFor(() => expect(boundary.chatVisionAvailable).toHaveBeenCalledTimes(1))
    const thinkingButton = screen.getByRole('button', { name: 'Thinking' })
    await waitFor(() => expect(thinkingButton.className).toContain('border-green-500'))
    expect(boundary.saveSetting).not.toHaveBeenCalled()

    expect(boundary.setLlmSettings).not.toHaveBeenCalled()

    // Thinking is the active model's own setting now: the click saves it there, not app-wide.
    await user.click(thinkingButton)
    await waitFor(() => expect(boundary.setLlmSettings).toHaveBeenCalledWith({ thinking: false }))
    expect(boundary.saveSetting).not.toHaveBeenCalledWith('composerThinking', false)
  })

  it('explains why a text-only model rejects an image and sends no unsupported content (#69)', async () => {
    const boundary = installApi({ active: FULL, models: [FULL], chatVision: false })
    const user = userEvent.setup()
    renderChat()
    await waitFor(() => expect(boundary.chatVisionAvailable).toHaveBeenCalled())

    await user.upload(imageInput(), new File(['png'], 'unsupported.png', { type: 'image/png' }))
    expect(
      await screen.findByText(/This model can't read images\. Switch to a vision model/i)
    ).toBeTruthy()
    expect(boundary.processFile).not.toHaveBeenCalled()
    expect(screen.queryByText('unsupported.png')).toBeNull()

    await sendChat(user, 'Continue with text only')
    expect(await screen.findByText('A red fox is standing in snow.')).toBeTruthy()
    expect((boundary.toolChat.mock.calls[0]![2] as { images: string[] }).images).toEqual([])
  })

  it('shows a damaged-image error and keeps the conversation usable (#70)', async () => {
    const boundary = installApi({
      active: FULL,
      models: [FULL],
      processFile: vi.fn(async () => {
        throw new Error('Unsupported or damaged image data.')
      })
    })
    const user = userEvent.setup()
    renderChat()

    await user.upload(imageInput(), new File(['broken'], 'damaged.png', { type: 'image/png' }))
    expect(await screen.findByText('Unsupported or damaged image data.')).toBeTruthy()

    await sendChat(user, 'The conversation should still work')
    expect(await screen.findByText('A red fox is standing in snow.')).toBeTruthy()
    expect(boundary.toolChat).toHaveBeenCalledTimes(1)
    expect((boundary.toolChat.mock.calls[0]![2] as { images: string[] }).images).toEqual([])
  })
})
