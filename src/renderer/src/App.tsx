import { appLocationPath, replaceAppLocation } from './lib/app-location'
import { openModelsTab } from './lib/readiness-actions'
import { useNewChatShortcut } from './lib/useNewChatShortcut'
import { FEATURE_NAMES } from '@offgrid/features'
import { TextMorph } from '@offgrid/operator-ui/operator/motion/text-morph'
import { ChatDetail } from './components/ChatDetail'
import { CommandPalette } from './components/CommandPalette'
import logo from './assets/logo.png'
import { useMeetingRecorder } from './useMeetingRecorder'
import { MemoryChat } from './components/MemoryChat'
import { PageShell } from './components/PageShell'
import type { ViewMode } from './lib/view-modes'
import {
  ACTIVE_CHAT_TAB_KEY,
  OPEN_CHAT_TABS_KEY,
  readOpenChatTabs
} from './components/MemoryChat/utlis'
import type { DemoPreset } from './components/explore/presetCatalog'
import { Settings, SETTINGS_DESTINATIONS } from './components/Settings'
import { drawnSettingsDestinations } from './components/pro/proSettingsCatalog'
import { SettingsPanel } from './components/SettingsPanel'
import { ModelPicker } from './components/ModelPicker'
import { ModelsScreen } from './components/ModelsScreen'
import { ProjectsScreen } from './components/ProjectsScreen'
import { ConnectorsScreen } from './components/ConnectorsScreen'
import { GatewayScreen } from './components/GatewayScreen'
import { Onboarding } from './components/Onboarding'
import {
  ONBOARDING_OPEN_KEY,
  PICKS_CHANGED_EVENT,
  pickedViews
} from './components/onboarding/picks'
import { guideTopics, needsPro } from './components/guide/guideKnowledge'
import { PermissionGate } from './components/PermissionGate'
import { PerformancePackGate } from './components/setup/PerformancePackGate'
import type { SearchHit } from './types'
// Open-core: pro screens live in the private pro package and render through the
// pro view-router; the free build shows the UpgradeScreen for those tabs.
import {
  clearProFeaturesRenderer,
  loadProFeaturesRenderer,
  type ProRendererActivation
} from './bootstrap/loadProFeaturesRenderer'
import { RendererEntitlementProvider } from './bootstrap/RendererEntitlementProvider'
import { shouldRemovePaidRendererAccess } from './bootstrap/entitlementRegistry'
import { useRendererEntitlement } from './bootstrap/useRendererEntitlement'
import { renderProView, type ProViewContext } from './bootstrap/proView'
import { UpgradeScreen } from './components/pro/UpgradeScreen'
import { FeatureGuide } from './components/FeatureGuide'
import {
  featureSupportsPlatform,
  getProFeature,
  proFeatureComingSoon,
  landingView
} from './components/pro/proCatalog'
import { currentPlatform, primaryModifier } from './lib/device'
import { routeSwitchedOff, useFeatureSwitchesView } from './lib/feature-switches-view'
import { NotificationProvider } from './hooks/NotificationProvider'
import { useNotifications } from './hooks/useNotifications'
import { ToastProvider } from './hooks/ToastProvider'
import { TranscriptionFallbackNotice } from './components/TranscriptionFallbackNotice'
import { UnfinishedUpdateNotice } from './components/UnfinishedUpdateNotice'
import { VoiceOfferNotice } from './components/VoiceOfferNotice'
import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react'
import { Sidebar, SidebarBody } from './components/ui/sidebar'
import { NavThemeToggle } from './components/ThemeToggle'
import { AnimatePresence } from 'motion/react'
import {
  IconMessageCircle,
  IconSettings,
  IconInfoCircle,
  IconDownload,
  IconFolders,
  IconPlug,
  IconServer2,
  IconLock,
  IconLoader2,
  IconArrowLeft,
  IconArrowRight,
  IconActivityHeartbeat,
  IconDeviceMobile,
  IconExternalLink,
  IconSparkles,
  IconStar,
  IconBriefcase,
  IconShieldLock,
  IconTool
} from '@tabler/icons-react'
import { PushPin, PushPinSlash } from '@phosphor-icons/react'
import { OFF_GRID_MOBILE_URL, openExternal } from './constants/links'
import { withUtm } from '@offgrid/core/shared/utm'
import { cn } from './lib/utils'
import { normalizeProNavigationIntent, type ProNavigationIntent } from './lib/pro-navigation'
import { navigateSearchHit } from './lib/search-navigation'
import { internalTabPaletteScreens } from './lib/paletteScreens'
import { getSlot, SLOTS } from './bootstrap/slotRegistry'
import { NavHighlight, ScreenTransition } from '@offgrid/operator-ui/operator/experience'
import { SidebarNavigationMenu } from './components/navigation/SidebarNavigationMenu'
import { StartupNotice } from './components/StartupNotice'
import { EmbeddingRebuildNotice } from './components/EmbeddingRebuildNotice'
import { CHAT_VIEW, setCurrentView } from './lib/current-view'
import { SHARED_COMPOSER_SLOT_ID } from './lib/chat-broadcast'
import {
  OPEN_ACTIVE_MODELS_PANEL_EVENT,
  OPEN_MODEL_SETTINGS_PANEL_EVENT,
  type ModelSettingsPanelTab
} from './lib/model-settings-panel'
import { callHook } from './bootstrap/hookRegistry'
import { track } from './lib/analytics'
import { setUsageScreen, usageScreenName } from './lib/usage-tracker'
import { AnalyticsPrompt } from './components/analytics/AnalyticsPrompt'
import { markTasksSeen } from './lib/task-side-panel'
import { internalTabLocation, internalTabPath, isInternalTabView } from './lib/internal-tab-route'
import {
  hasPathSubroute,
  restoreRouteScroll,
  routeScroller,
  routeScrollTop
} from './lib/route-history'
import {
  NOTIFICATION_OPEN_TARGET_CHANNEL,
  NOTIFICATION_RESOLVE_TARGET_HOOK,
  NOTIFICATION_SUBSCRIBE_EXTERNAL_ITEMS_HOOK,
  NOTIFICATION_SUBSCRIBE_EXTERNAL_UNREAD_HOOK,
  type NotificationExternalItemSubscriber,
  type NotificationExternalUnreadSubscriber
} from './lib/notification-hooks'

interface LaunchRoute {
  view: ViewMode
  subroute: string | null
  section: string | null
}

/** Screens a launch URL may name. */
const LAUNCH_VIEWS: Record<string, ViewMode> = {
  '/explore': 'explore',
  '/god': 'explore',
  '/day': 'day',
  '/replay': 'replay',
  '/reflect': 'reflect',
  '/actions': 'actions',
  '/connectors': 'connectors',
  '/meetings': 'meetings',
  '/chat': CHAT_VIEW,
  '/entities': 'entities',
  '/models': 'models',
  '/gateway': 'gateway',
  '/projects': 'projects',
  '/notifications': 'notifications',
  '/search': 'search',
  '/settings': 'settings',
  '/voice': 'voice',
  '/vault': 'vault',
  '/devices': 'devices',
  '/video': 'video',
  '/scribe': 'scribe',
  '/notes': 'notes',
  '/guide': 'guide'
}

/**
 * The screen the launch URL names (a deep link, a refresh), or null for a bare launch ('/', or an
 * empty hash in the built app), which keeps landingView: a free install must open on Models, never
 * on a locked Day screen. Read before the first render, so recording the first history entry can
 * never overwrite the URL it came from.
 */
function launchRoute(path: string): LaunchRoute | null {
  const internalTab = internalTabLocation(path)
  if (internalTab) return { view: internalTab.view, subroute: internalTab.subroute, section: null }
  if (path.startsWith('/video/'))
    return { view: 'video', subroute: path.slice('/video/'.length) || null, section: null }
  if (path.startsWith('/notes/'))
    return { view: 'notes', subroute: path.slice('/notes/'.length) || null, section: null }
  if (path.startsWith('/scribe/'))
    return { view: 'scribe', subroute: path.slice('/scribe/'.length) || null, section: null }
  if (path.startsWith('/settings/')) {
    let section: string | null = null
    try {
      section = decodeURIComponent(path.slice('/settings/'.length)) || null
    } catch {
      section = null
    }
    return { view: 'settings', subroute: null, section }
  }
  const view = LAUNCH_VIEWS[path]
  return view ? { view, subroute: null, section: null } : null
}

interface NavigationIntent {
  view: ViewMode
  section?: string
  subroute?: string
  conversationId?: string
  draftPrompt?: string
}

/** The hash route of a screen: /video/watch/<id>, /settings/<section>, /models/image, ... */
function routePath(
  viewMode: ViewMode,
  navigationSubroute: string | null,
  settingsSection: string | null
): string {
  const urlMap: Record<ViewMode, string> = {
    explore: '/explore',
    day: '/day',
    replay: '/replay',
    reflect: '/reflect',
    actions: '/actions',
    connectors: '/connectors',
    meetings: '/meetings',
    dashboard: '/dashboard',
    'memory-chat': '/chat',
    chats: '/chats',
    tasks: '/tasks',
    entities: '/entities',
    models: '/models',
    gateway: '/gateway',
    projects: '/projects',
    notifications: '/notifications',
    search: '/search',
    settings: '/settings',
    clipboard: '/clipboard',
    voice: '/voice',
    vault: '/vault',
    devices: '/devices',
    video: '/video',
    scribe: '/scribe',
    notes: '/notes',
    guide: '/guide'
  }

  if (viewMode === 'settings' && settingsSection)
    return `/settings/${encodeURIComponent(settingsSection)}`
  if (isInternalTabView(viewMode)) return internalTabPath(viewMode, navigationSubroute)
  if (hasPathSubroute(viewMode) && navigationSubroute)
    return `${urlMap[viewMode]}/${navigationSubroute}`
  return urlMap[viewMode]
}

/** One browser history entry: the screen, and where its page was scrolled. */
interface RouteEntry {
  nav: NavigationState
  idx: number
  scroll: number
}

// Navigation state type for history tracking
interface NavigationState {
  viewMode: ViewMode
  subroute: string | null
  settingsSection: string | null
  selectedSessionId: string | null
  selectedEntityId: number | null
  selectedProjectId: string | null
}

// One rule for the look of EVERY sidebar row - nav items, the model-status row, the mobile-app
// link. The Tailwind palette is remapped onto the theme-aware --og-* tokens in assets/main.css,
// so these classes already flip with data-theme and no `dark:` variant belongs here: `dark:` is
// Tailwind's own prefers-color-scheme media query, a SECOND source of truth for the theme that
// disagrees with data-theme whenever the app theme and the OS theme differ.
// The tell that made this visible: neutral-900 is a SURFACE token here (#f5f5f5 in light), not a
// text token, so `hover:text-neutral-900` painted the label near-white on a near-white row.
const navRowClass = (expanded: boolean, active = false): string =>
  cn(
    'group/nav relative isolate flex items-center gap-3 rounded-lg py-2 text-sm',
    expanded ? 'px-3' : 'justify-center px-0',
    active ? 'text-emerald-400' : 'text-neutral-400 hover:bg-neutral-500/10 hover:text-white'
  )

// Model-server health dot for the sidebar. Uses the same authoritative chat probe
// as the full System Health panel, through a narrow IPC projection that does not
// re-check permissions, the gateway, image generation, and native helpers every
// five seconds. Green = running, amber = starting, grey = not loaded yet, red = stopped.
type ChatHealth = 'ready' | 'starting' | 'idle' | 'none' | 'down' | null
function ModelStatusDot({
  open,
  onClick
}: {
  open: boolean
  onClick: () => void
}): React.ReactElement {
  const [status, setStatus] = useState<ChatHealth>(null)
  useEffect(() => {
    let live = true
    let refreshInFlight: Promise<void> | null = null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = (window as any).api
    const applyHealth = (chat: { status?: string } | null | undefined): void => {
      const next: ChatHealth =
        chat?.status === 'ready' || chat?.status === 'starting' || chat?.status === 'idle'
          ? chat.status
          : chat?.status === 'not_installed'
            ? 'none'
            : 'down'
      if (live) setStatus(next)
    }
    const refresh = (): void => {
      if (refreshInFlight !== null) return
      refreshInFlight = Promise.resolve(api?.chatHealth?.())
        .then(applyHealth)
        .catch(() => {
          if (live) setStatus('down')
        })
        .finally(() => {
          refreshInFlight = null
        })
    }
    const refreshWhenVisible = (): void => {
      if (document.visibilityState === 'visible') refresh()
    }
    const offChanged = api?.onChatHealthChanged?.(applyHealth)
    refresh()
    window.addEventListener('focus', refreshWhenVisible)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    const id = setInterval(refreshWhenVisible, 60_000)
    return () => {
      live = false
      clearInterval(id)
      window.removeEventListener('focus', refreshWhenVisible)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      try {
        offChanged?.()
      } catch {
        /* preload subscription already closed */
      }
    }
  }, [])
  const color =
    status == null
      ? 'text-neutral-500'
      : status === 'ready'
        ? 'text-green-500'
        : status === 'starting'
          ? 'text-amber-500'
          : status === 'idle'
            ? 'text-neutral-500'
            : status === 'none'
              ? 'text-amber-500'
              : 'text-red-500'
  const text =
    status == null
      ? 'Checking…'
      : status === 'ready'
        ? 'Model running'
        : status === 'starting'
          ? 'Model starting'
          : status === 'idle'
            ? 'Model loads on first use'
            : status === 'none'
              ? 'No model'
              : 'Model stopped'
  const label =
    status === 'down'
      ? 'Model server stopped. Open Setup and health.'
      : status === 'none'
        ? 'No chat model yet. Get a model.'
        : `Model server: ${text.toLowerCase()}. Open Setup and health.`
  return (
    <button
      type="button"
      onClick={status === 'none' ? () => openModelsTab('chat') : onClick}
      title={label}
      aria-label={label}
      data-slot="button"
      className={navRowClass(open)}
    >
      <IconActivityHeartbeat className={cn('h-5 w-5 shrink-0', color)} />
      {open && (
        <TextMorph as="span" className="flex-1 whitespace-nowrap text-left text-xs">
          {text}
        </TextMorph>
      )}
    </button>
  )
}

function AppContent(): React.JSX.Element {
  const { addNotification, unreadCount } = useNotifications()

  // Main owns entitlement truth. The preload value seeds this renderer, then
  // license:changed keeps it live without a restart.
  const { isPro, setIsPro } = useRendererEntitlement()
  // Re-render once pro renderer features have activated (registers the view-router).
  const [proReady, setProReady] = useState(false)
  const [proActivation, setProActivation] = useState<ProRendererActivation>('none')
  const proActivationRevision = useRef(0)
  const activateRendererFeatures = useCallback(async (): Promise<void> => {
    const revision = ++proActivationRevision.current
    const activation = await loadProFeaturesRenderer()
    if (revision !== proActivationRevision.current) return
    setProActivation(activation)
    setProReady(true)
  }, [])
  const TaskWorkspace = proReady ? getSlot(SLOTS.taskWorkspace) : undefined
  // The Tasks page puts the task panel's buttons on its own title line, so the panel needs no
  // header row of its own under the page title.
  const [taskHeaderActions, setTaskHeaderActions] = useState<HTMLElement | null>(null)
  // Rendered at the app root, NOT inside the route switch: a running task follows the user across
  // navigation, so a route-scoped mount would unmount it exactly when it is wanted.
  const TaskFloatingView = proReady ? getSlot(SLOTS.taskFloatingView) : undefined
  const [externalUnreadCount, setExternalUnreadCount] = useState(0)
  useEffect(() => {
    void activateRendererFeatures()
    return () => {
      proActivationRevision.current += 1
    }
  }, [activateRendererFeatures])

  useEffect(() => {
    if (!proReady || !isPro) {
      setExternalUnreadCount(0)
      return
    }
    return callHook<ReturnType<NotificationExternalUnreadSubscriber>>(
      NOTIFICATION_SUBSCRIBE_EXTERNAL_UNREAD_HOOK,
      setExternalUnreadCount
    )
  }, [isPro, proReady])

  useEffect(() => {
    if (!proReady || !isPro) return
    return callHook<ReturnType<NotificationExternalItemSubscriber>>(
      NOTIFICATION_SUBSCRIBE_EXTERNAL_ITEMS_HOOK,
      addNotification
    )
  }, [addNotification, isPro, proReady])

  // Open on Day only where the catalog supports it.
  const [launch] = useState(() => launchRoute(appLocationPath()))
  // The screens onboarding's picks open, in pick order: they lead the sidebar, and the app opens on
  // the first one this computer can show you. No picks: the sidebar and landing are as before.
  const readPicked = (): ViewMode[] => {
    const topics = guideTopics(currentPlatform(), { unsupported: true })
    return pickedViews((id) => topics.find((topic) => topic.id === id)?.route) as ViewMode[]
  }
  const [picked, setPicked] = useState(readPicked)
  // A change in Settings → Features reorders the menu at once.
  useEffect(() => {
    const update = (): void => setPicked(readPicked())
    window.addEventListener(PICKS_CHANGED_EVENT, update)
    return () => window.removeEventListener(PICKS_CHANGED_EVENT, update)
    // readPicked reads storage only.
  }, [])
  // Features switched off in Settings › Features: none of their screens shows.
  const featureSwitches = useFeatureSwitchesView()
  const landingWhenOn = (): ViewMode => {
    const landing = landingView(currentPlatform(), isPro)
    return routeSwitchedOff(landing, featureSwitches) ? 'models' : landing
  }
  const [viewMode, commitViewMode] = useState<ViewMode>(
    () =>
      launch?.view ??
      picked.find((view) => {
        const feature = getProFeature(view)
        return (
          !routeSwitchedOff(view, featureSwitches) &&
          (!feature ||
            (featureSupportsPlatform(feature, currentPlatform()) && (isPro || !needsPro(view))))
        )
      }) ??
      landingWhenOn()
  )
  // Switching off the feature on screen leaves it for the first screen. The first screen takes the
  // switched-off screen's place in history: a new entry would send every Back to the same redirect.
  const replaceNextEntry = useRef(false)
  useEffect(() => {
    if (routeSwitchedOff(viewMode, featureSwitches)) {
      replaceNextEntry.current = true
      commitViewMode(landingWhenOn())
    }
    // landingWhenOn reads only isPro and the switches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [featureSwitches, viewMode, isPro])
  // Visiting the Tasks screen counts as seeing them, on the way in and on the way out.
  useEffect(() => {
    if (viewMode !== 'tasks') return
    markTasksSeen()
    return () => markTasksSeen()
  }, [viewMode])
  const [settingsSection, setSettingsSection] = useState<string | null>(launch?.section ?? null)
  const [settingsNavigationKey, setSettingsNavigationKey] = useState(0)
  const [navigationSubroute, setNavigationSubroute] = useState<string | null>(
    launch?.subroute ?? null
  )
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false)
  const [activeModelsOpen, setActiveModelsOpen] = useState(false)
  const [modelSettingsTab, setModelSettingsTab] = useState<ModelSettingsPanelTab>('model')
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  // Version of a downloaded-and-staged update (null = none). Surfaced as a banner
  // with a "Restart to update" button — Squirrel only applies on a clean quit, so
  // we drive the install explicitly instead of waiting for one.
  const [updateReady, setUpdateReady] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  // A newer llama.cpp is installed for the gateway's kept models; they move on "Restart models".
  const [keptEngineReady, setKeptEngineReady] = useState(false)
  const [restartingKept, setRestartingKept] = useState(false)
  useEffect(() => {
    // Checked on load too: an engine that installed before this window opened still shows.
    window.api
      .keepLoadedEngineUpdateReady()
      .then((ready: boolean) => {
        if (ready) setKeptEngineReady(true)
      })
      .catch(() => {})
    return window.api.onKeepLoadedEngineUpdate(() => setKeptEngineReady(true))
  }, [])
  const [selectedEntityId, setSelectedEntityId] = useState<number | null>(null)
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  // Search filter + sort live here (not in the screen) so they survive navigating
  // to a result and back.
  const [searchSources, setSearchSources] = useState<string[]>([])
  const [searchSort, setSearchSort] = useState<'relevance' | 'recency' | 'match'>('relevance')
  const [replayTarget, setReplayTarget] = useState<number | null>(null)
  // A search hit can deep-link to a specific meeting; cleared on leaving Meetings.
  const [meetingTarget, setMeetingTarget] = useState<number | null>(null)
  const [meetingEventTarget, setMeetingEventTarget] = useState<number | null>(null)
  // Which tab the Actions screen opens on when reached via a Day "View all" link.
  const [actionsMode, setActionsMode] = useState<'todo' | 'approvals' | null>(null)
  const [actionTarget, setActionTarget] = useState<number | null>(null)
  const [approvalTarget, setApprovalTarget] = useState<number | null>(null)
  const [calendarEventTarget, setCalendarEventTarget] = useState<number | null>(null)
  // When set, the Actions to-do list opens filtered to this entity (from clicking
  // a person chip on a to-do — "all to-dos for Ali").
  const [actionsEntity, setActionsEntity] = useState<{ id: number; name: string } | null>(null)
  // Chat's split view: one pane per open tab (up to six), each keeping its own tabs.
  const [chatPanes, setChatPanes] = useState<string[] | null>(null)
  // On by default: the first question goes to every pane's model; follow-ups can go to one pane.
  const [chatBroadcast, setChatBroadcast] = useState(true)
  const toggleChatBroadcast = useCallback(() => setChatBroadcast((on) => !on), [])
  // Add or remove the last pane (two to six). A new pane starts on a new chat; a pane's model choice is kept.
  const setChatPaneCount = useCallback((count: number) => {
    setChatPanes((current) => {
      if (!current) return current
      const next = Math.min(6, Math.max(2, count))
      if (next <= current.length) return current.slice(0, next)
      for (let index = current.length; index < next; index++) {
        try {
          window.localStorage.setItem(`${OPEN_CHAT_TABS_KEY}:pane-${index}`, '[]')
          window.localStorage.removeItem(`${ACTIVE_CHAT_TAB_KEY}:pane-${index}`)
        } catch {
          // The pane still opens, on a new chat.
        }
      }
      return [...current, ...Array<string>(next - current.length).fill('')]
    })
  }, [])
  const toggleChatSplit = useCallback(() => {
    setChatPanes((current) => {
      if (current) return null
      const tabs = readOpenChatTabs().slice(0, 6)
      // At least two panes: with fewer open tabs, the rest start on a new chat.
      const panes = [...tabs, '', ''].slice(0, Math.max(2, tabs.length))
      panes.forEach((conversationId, index) => {
        try {
          window.localStorage.setItem(
            `${OPEN_CHAT_TABS_KEY}:pane-${index}`,
            JSON.stringify(conversationId ? [conversationId] : [])
          )
          if (conversationId)
            window.localStorage.setItem(`${ACTIVE_CHAT_TAB_KEY}:pane-${index}`, conversationId)
          else window.localStorage.removeItem(`${ACTIVE_CHAT_TAB_KEY}:pane-${index}`)
        } catch {
          // Each pane still opens, on a new chat.
        }
      })
      return panes
    })
  }, [])
  // Target chat to open in the main Chat screen (from the Projects tab): an
  // existing conversation, or a request to start a new chat scoped to a project.
  const [chatTarget, setChatTarget] = useState<{
    conversationId?: string
    approvalId?: number
    projectId?: string
    openGallery?: boolean
    presetId?: string
    draftPrompt?: string
    fresh?: boolean
  } | null>(null)
  // Navigation is unconditional. Leaving a chat with a task running used to prompt, because the
  // live view was lost on the way out; a running task now follows you in a floating card
  // (tasks.floatingView), so there is nothing left to warn about.
  const navigateTo = useCallback((destination: ViewMode, prepare?: () => void): void => {
    setNavigationSubroute(null)
    prepare?.()
    // God's screen is the explore view. Any route that names it "god" lands on the same screen
    // and the same entitlement check as the sidebar, never on a generic upgrade page.
    commitViewMode((destination as string) === 'god' ? 'explore' : destination)
  }, [])
  const openNewChat = useCallback(
    () => navigateTo('memory-chat', () => setChatTarget({ fresh: true })),
    [navigateTo]
  )
  useNewChatShortcut(viewMode === 'memory-chat', openNewChat)
  // God (Pro) mounts through slots: its screen, an always-on root, and its nav item's dot.
  const GodScreen = proReady && isPro ? getSlot(SLOTS.godScreen) : undefined
  const GodRoot = proReady && isPro ? getSlot(SLOTS.godRoot) : undefined
  const AppRoot = proReady && isPro ? getSlot(SLOTS.appRoot) : undefined
  const GodBadge = proReady && isPro ? getSlot(SLOTS.godBadge) : undefined
  const openGod = useCallback((): void => navigateTo('explore'), [navigateTo])
  const [sidebarHovered, setSidebarHovered] = useState(false)
  const [sidebarPinned, setSidebarPinned] = useState(() => readSidebarPinned())
  const sidebarOpen = sidebarPinned || sidebarHovered
  const toggleSidebarPinned = (): void => {
    setSidebarPinned((pinned) => {
      writeSidebarPinned(!pinned)
      return !pinned
    })
  }
  const rec = useMeetingRecorder(isPro && proReady)

  const setTaskDetailSidebarMode = useCallback((detailOpen: boolean): void => {
    if (detailOpen) setSidebarHovered(false)
  }, [])

  // The meeting recording lifecycle (detect → record → warn → stop → finalize) is
  // owned by the main-process MeetingController. This view just reflects rec.* and
  // offers a stop command — no detection, no timers, no start/stop decisions here.

  // Tell the capture layer which screen is showing, so self-capture can skip the
  // memory-mirror views (Day/Replay/Entities/…) and avoid looping the graph.
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window.api as any)?.reportSelfView?.(viewMode)
  }, [viewMode])

  // Opt-in usage data: one view per screen change (a view, its settings section, internal tab or
  // Video Studio page), with the screen left and the time spent on it while the window was in use.
  // The screen is a fixed name; nothing about its content is sent.
  useEffect(() => {
    setUsageScreen(usageScreenName(viewMode, navigationSubroute, settingsSection))
  }, [viewMode, navigationSubroute, settingsSection])

  // Browser history is the one navigation stack. `routeIndex` is where this screen sits in it and
  // `routeMax` how far Forward can go, so the toolbar arrows know when they apply.
  const routeIndex = useRef(-1)
  const routeMax = useRef(-1)
  const isNavigatingHistory = useRef(false)
  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)
  const syncNavFlags = useCallback(() => {
    setCanGoBack(routeIndex.current > 0)
    setCanGoForward(routeIndex.current < routeMax.current)
  }, [])

  const removePaidRendererAccess = useCallback((): void => {
    // Remove capability seams before React changes the route. No paid view,
    // slot, settings section, hook, screen, or nav entry can run after this.
    clearProFeaturesRenderer()
    proActivationRevision.current += 1
    setIsPro(false)
    setProActivation('none')
    setProReady(false)
    void activateRendererFeatures()

    // Paid screens may sit in history: start a fresh history at the current screen.
    routeIndex.current = -1
    routeMax.current = -1
    isNavigatingHistory.current = false
    setCanGoBack(false)
    setCanGoForward(false)
    setSettingsSection(null)
    setNavigationSubroute(null)
    setActiveModelsOpen(false)
    setModelSettingsOpen(false)
    setModelSettingsTab('model')
    setSelectedSessionId(null)
    setSelectedEntityId(null)
    setSelectedProjectId(null)
    setSearchQuery('')
    setSearchSources([])
    setSearchSort('relevance')
    setReplayTarget(null)
    setMeetingTarget(null)
    setMeetingEventTarget(null)
    setActionsMode(null)
    setActionTarget(null)
    setApprovalTarget(null)
    setCalendarEventTarget(null)
    setActionsEntity(null)
    setChatTarget(null)
    commitViewMode('day')
  }, [activateRendererFeatures, setIsPro])

  useEffect(() => {
    const license = window.api.license
    if (!license || typeof license.onChanged !== 'function') return
    let active = true
    const applyStatus = (info: ProLicenseInfo): void => {
      if (!active) return
      if (info.isPro) {
        setIsPro(true)
        void activateRendererFeatures()
        return
      }
      if (!shouldRemovePaidRendererAccess(info)) return
      removePaidRendererAccess()
    }
    const off = license.onChanged(applyStatus)
    void license
      .status()
      .then(applyStatus)
      .catch(() => {})
    return () => {
      active = false
      off()
    }
  }, [activateRendererFeatures, removePaidRendererAccess, setIsPro])

  // Programmatic navigation from outside the shell (e.g. the first-run gate's
  // "pick a model yourself" CTA) — switch the active view without a remount.
  useEffect(() => {
    const onNav = (e: Event): void => {
      const intent = (e as CustomEvent<unknown>).detail
      if (typeof intent === 'string') {
        navigateTo(intent as ViewMode, () => {
          setSettingsSection(null)
          setNavigationSubroute(null)
        })
        return
      }
      if (!intent || typeof intent !== 'object' || !('view' in intent)) return
      const navigation = intent as NavigationIntent
      navigateTo(navigation.view, () => {
        setSettingsSection(navigation.view === 'settings' ? (navigation.section ?? null) : null)
        if (navigation.view === 'settings') setSettingsNavigationKey((value) => value + 1)
        setNavigationSubroute(
          isInternalTabView(navigation.view) || hasPathSubroute(navigation.view)
            ? (navigation.subroute ?? null)
            : null
        )
        if (
          navigation.view === 'memory-chat' &&
          (navigation.conversationId || navigation.draftPrompt)
        ) {
          setChatTarget({
            conversationId: navigation.conversationId,
            draftPrompt: navigation.draftPrompt
          })
        }
      })
    }
    window.addEventListener('og:navigate', onNav)
    // Main-driven navigation (tray → a screen).
    const offNav = window.api.onNavigate((v: string) => {
      navigateTo(v as ViewMode, () => {
        setNavigationSubroute(null)
        setSettingsSection(null)
      })
    })
    return () => {
      window.removeEventListener('og:navigate', onNav)
      offNav()
    }
  }, [navigateTo])

  useEffect(() => {
    const open = (event: Event): void => {
      const detail = (event as CustomEvent<{ tab?: ModelSettingsPanelTab } | undefined>).detail
      const requestedTab = detail ? detail.tab : undefined
      setActiveModelsOpen(false)
      setModelSettingsTab(requestedTab ?? 'model')
      setModelSettingsOpen(true)
    }
    window.addEventListener(OPEN_MODEL_SETTINGS_PANEL_EVENT, open)
    return () => window.removeEventListener(OPEN_MODEL_SETTINGS_PANEL_EVENT, open)
  }, [])

  useEffect(() => {
    if (viewMode === 'memory-chat') return
    const open = (): void => {
      setModelSettingsOpen(false)
      setActiveModelsOpen(true)
    }
    window.addEventListener(OPEN_ACTIVE_MODELS_PANEL_EVENT, open)
    return () => window.removeEventListener(OPEN_ACTIVE_MODELS_PANEL_EVENT, open)
  }, [viewMode])

  // Update browser URL when view mode changes
  useEffect(() => {
    const newPath = routePath(viewMode, navigationSubroute, settingsSection)
    if (appLocationPath() !== newPath) {
      replaceAppLocation(newPath)
    }
    // Publish the view for anything that needs to reason about the current screen. replaceState
    // fires no event, so the URL alone is not observable.
    setCurrentView(viewMode)
  }, [navigationSubroute, settingsSection, viewMode])

  // Record the committed destination before paint so an immediate keyboard/back-button action
  // cannot observe the new screen while history still points at the previous screen. A passive
  // effect left a real race here under renderer load: Cmd+[ could skip the selected project.
  useLayoutEffect(() => {
    if (isNavigatingHistory.current) {
      isNavigatingHistory.current = false
      syncNavFlags()
      return
    }
    const currentState: NavigationState = {
      viewMode,
      subroute:
        isInternalTabView(viewMode) || hasPathSubroute(viewMode) ? navigationSubroute : null,
      settingsSection: viewMode === 'settings' ? settingsSection : null,
      selectedSessionId,
      selectedEntityId,
      selectedProjectId
    }
    const path = routePath(viewMode, currentState.subroute, currentState.settingsSection)
    const url = window.location.protocol === 'file:' ? `#${path}` : path
    const held = window.history.state as RouteEntry | null
    const replaceEntry = replaceNextEntry.current
    replaceNextEntry.current = false
    if (routeIndex.current < 0 || !held?.nav) {
      // The first screen of this history.
      routeIndex.current = 0
      routeMax.current = 0
      window.history.replaceState(
        { nav: currentState, idx: 0, scroll: 0 } satisfies RouteEntry,
        '',
        url
      )
    } else if (replaceEntry) {
      window.history.replaceState(
        { nav: currentState, idx: held.idx, scroll: 0 } satisfies RouteEntry,
        '',
        url
      )
    } else if (JSON.stringify(held.nav) !== JSON.stringify(currentState)) {
      routeIndex.current = held.idx + 1
      routeMax.current = routeIndex.current
      window.history.pushState(
        { nav: currentState, idx: routeIndex.current, scroll: 0 } satisfies RouteEntry,
        '',
        url
      )
    }
    syncNavFlags()
  }, [
    viewMode,
    navigationSubroute,
    settingsSection,
    selectedSessionId,
    selectedEntityId,
    selectedProjectId,
    syncNavFlags
  ])

  // Keep each history entry's scroll position current, so Back returns to the same place.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const onScroll = (event: Event): void => {
      if (event.target !== routeScroller()) return
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        const held = window.history.state as RouteEntry | null
        if (held?.nav) window.history.replaceState({ ...held, scroll: routeScrollTop() }, '')
      }, 200)
    }
    document.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('scroll', onScroll, true)
      if (timer) clearTimeout(timer)
    }
  }, [])

  // Back and Forward land here: restore that entry's screen, then its scroll position.
  useEffect(() => {
    const onPop = (event: PopStateEvent): void => {
      const entry = event.state as RouteEntry | null
      if (!entry?.nav) return
      routeIndex.current = entry.idx
      const target = entry.nav
      navigateTo(target.viewMode, () => {
        isNavigatingHistory.current = true
        setNavigationSubroute(target.subroute)
        setSettingsSection(target.settingsSection)
        setSelectedSessionId(target.selectedSessionId)
        setSelectedEntityId(target.selectedEntityId)
        setSelectedProjectId(target.selectedProjectId)
      })
      restoreRouteScroll(entry.scroll)
      syncNavFlags()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [navigateTo, syncNavFlags])

  // Subscribe to informational notification events from the main process. Action
  // approvals live only in Actions and never create a notification copy.
  useEffect(() => {
    const unsubscribers: (() => void)[] = []

    // A new version finished downloading and is staged — show the restart banner.
    // Seed from main too: on macOS the app can keep running with no windows, so a
    // download that finished before this window existed would otherwise be missed
    // (the event only reaches windows open at download time).
    window.api
      .getStagedUpdateVersion()
      .then((v) => {
        if (v) setUpdateReady(v)
      })
      .catch(() => {})
    unsubscribers.push(
      window.api.onUpdateDownloaded((data) => {
        setUpdateReady(data.version)
      })
    )

    return () => {
      unsubscribers.forEach((unsub) => unsub())
    }
  }, [])

  // Back and Forward walk the browser history; popstate restores the screen.
  const navigateBack = useCallback(() => {
    if (routeIndex.current > 0) window.history.back()
  }, [])
  const navigateForward = useCallback(() => {
    if (routeIndex.current < routeMax.current) window.history.forward()
  }, [])

  const handleBack = useCallback(() => {
    navigateBack()
  }, [navigateBack])

  // Navigation handlers for MemoryChat
  // A chat cited in an answer is one of your own conversations: open it in Chat, as Search does.
  const handleOpenConversation = useCallback(
    (conversationId: string) => {
      navigateTo('memory-chat', () => setChatTarget({ conversationId }))
    },
    [navigateTo]
  )

  const handleSelectEntity = useCallback(
    (entityId: number) => {
      navigateTo('entities', () => setSelectedEntityId(entityId))
    },
    [navigateTo]
  )

  // Pro navigation is defined below; search hits (a to-do) reach it through this ref.
  const handleProNavigateRef = useRef<((intent: ProNavigationIntent) => void) | null>(null)

  // Universal-search result → jump to the exact thing: open its source URL, the
  // owning entity/memory/meeting, or seek Replay to that captured moment.
  const handleOpenHit = useCallback(
    (hit: SearchHit) => {
      navigateSearchHit(hit, {
        selectEntity: handleSelectEntity,
        openMeeting: (meetingId) => {
          navigateTo('meetings', () => setMeetingTarget(meetingId))
        },
        openChat: (target) => {
          navigateTo('memory-chat', () => setChatTarget(target))
        },
        openReplay: (timestamp) => {
          navigateTo('replay', () => setReplayTarget(timestamp))
        },
        openAction: (actionId) => handleProNavigateRef.current?.({ view: 'actions', actionId }),
        openLink: (url) => {
          window.open(url, '_blank', 'noopener')
        }
      })
    },
    [handleSelectEntity, navigateTo]
  )

  const openSearch = useCallback(
    (q: string) => {
      navigateTo('search', () => setSearchQuery(q))
    },
    [navigateTo]
  )

  const handleProNavigate = useCallback(
    (rawIntent: ProNavigationIntent): void => {
      const intent = normalizeProNavigationIntent(rawIntent)
      if (!intent) return

      if (intent.view === 'chat') {
        if ('conversationId' in intent) {
          navigateTo('memory-chat', () => setChatTarget({ conversationId: intent.conversationId }))
          return
        }
        void window.api.approvalsExecutionChat(intent.approvalId).then((conversationId) => {
          if (!conversationId) return
          navigateTo('memory-chat', () =>
            setChatTarget({ conversationId, approvalId: intent.approvalId })
          )
        })
        return
      }
      navigateTo(intent.view, () => {
        if (intent.view === 'actions') {
          setActionTarget(intent.actionId ?? null)
          setApprovalTarget(intent.approvalId ?? null)
          setActionsMode(intent.mode ?? (intent.approvalId ? 'approvals' : 'todo'))
          setActionsEntity(intent.entity ?? null)
        } else if (intent.view === 'day') {
          setCalendarEventTarget(intent.calendarEventId ?? null)
        } else if (intent.view === 'replay') {
          setReplayTarget(intent.seekMs ?? null)
        } else {
          setMeetingTarget(intent.meetingId ?? null)
          setMeetingEventTarget(intent.calendarEventId ?? null)
          // Calendar is a URL tab (/meetings/calendar), so Back returns to it.
          setNavigationSubroute(intent.mode === 'calendar' ? 'calendar' : null)
        }
      })
    },
    [navigateTo]
  )
  useEffect(() => {
    handleProNavigateRef.current = handleProNavigate
  }, [handleProNavigate])

  useEffect(() => {
    if (!proReady || !isPro) return
    return window.api.proOn?.(NOTIFICATION_OPEN_TARGET_CHANNEL, (rawTarget) => {
      const destination = callHook<ProNavigationIntent>(NOTIFICATION_RESOLVE_TARGET_HOOK, rawTarget)
      if (destination) {
        track('notification_clicked', { type: destination.view })
        handleProNavigate(destination)
      }
    })
  }, [handleProNavigate, isPro, proReady])

  // Deep-link targets (Replay moment, specific meeting) are one-shot: clear them
  // only when we ACTUALLY LEAVE the screen that consumes them — tracked against the
  // previous view. Clearing via a viewMode+target dependency raced the navigation
  // (the target was wiped on the same transition that set it, so Replay opened on
  // "today"); keying off the transition out fixes that.
  const prevViewRef = useRef(viewMode)
  useEffect(() => {
    const prev = prevViewRef.current
    prevViewRef.current = viewMode
    if (prev === viewMode) return
    if (prev === 'replay' && viewMode !== 'replay') setReplayTarget(null)
    if (prev === 'meetings' && viewMode !== 'meetings') {
      setMeetingTarget(null)
      setMeetingEventTarget(null)
    }
    if (prev === 'day' && viewMode !== 'day') setCalendarEventTarget(null)
    if (prev === 'actions' && viewMode !== 'actions') {
      setActionTarget(null)
      setApprovalTarget(null)
      setActionsMode(null)
      setActionsEntity(null)
    }
  }, [viewMode])

  // Open a project chat in the main Chat screen (existing convo or new-in-project).
  const handleOpenProjectChat = useCallback(
    (target: { conversationId?: string; projectId?: string }) => {
      navigateTo('memory-chat', () => setChatTarget(target))
    },
    [navigateTo]
  )

  const handleOpenChatOwner = useCallback(
    (target: { conversationId?: string; openGallery?: boolean }) => {
      navigateTo('memory-chat', () => setChatTarget(target))
    },
    [navigateTo]
  )

  // Run an Explore preset: open a fresh chat with its catalog-owned intake form. The form collects
  // the complete brief before one detailed user message reaches the model.
  const handleRunPreset = useCallback(
    (preset: DemoPreset) => {
      navigateTo('memory-chat', () => setChatTarget({ presetId: preset.id }))
    },
    [navigateTo]
  )

  const handleOpenSkillPreset = useCallback(
    (preset: DemoPreset) => {
      navigateTo('memory-chat', () => setChatTarget({ presetId: preset.id }))
    },
    [navigateTo]
  )

  // Back and Forward (Cmd+[ / Cmd+]; on Windows and Linux also Ctrl or Super+[ and Alt+Left/Right)
  // come from the main process, so they work wherever focus is, even in a text field or a web view.
  useEffect(
    () =>
      window.api.onHistoryNavigate((direction) => {
        track('shortcut_used', { shortcut: direction === 'back' ? 'back' : 'forward' })
        if (direction === 'back') {
          if (activeModelsOpen) setActiveModelsOpen(false)
          else if (modelSettingsOpen) setModelSettingsOpen(false)
          else navigateBack()
        } else navigateForward()
      }),
    [activeModelsOpen, modelSettingsOpen, navigateBack, navigateForward]
  )

  // Original sidebar order preserved. Pro tabs pull their icon/label from the
  // static catalogue and are marked locked in the free build (open the
  // UpgradeScreen); core tabs (Projects / Chat / Models / Settings) sit where
  // they always did.
  // A missing catalog entry must NEVER blank the whole app — no error boundary
  // wraps the nav, so a TypeError here white-screens every user on boot (0.0.34).
  // If a route has no ProFeature, skip that item and warn; a dropped tab is
  // recoverable, a render-time throw is not.
  type NavItem = { label: string; icon: React.ReactNode; view: ViewMode; locked?: boolean }
  const proItem = (route: string): NavItem | null => {
    const f = getProFeature(route)
    if (!f) {
      console.warn(`[nav] no pro catalog entry for "${route}" — skipping nav item`)
      return null
    }
    if (routeSwitchedOff(route, featureSwitches)) return null
    return {
      label: f.label,
      icon: <f.icon className="h-5 w-5 shrink-0 text-neutral-400" weight="regular" />,
      view: f.route as ViewMode,
      locked:
        !featureSupportsPlatform(f, currentPlatform()) ||
        (!isPro &&
          !(route === 'tasks' && TaskWorkspace) &&
          !(route === 'devices' && proActivation === 'entitlement-bootstrap'))
    }
  }
  // Icons take no color — the nav button drives it (emerald when active).
  const navItems = (...items: Array<NavItem | null>): NavItem[] =>
    items.filter((item): item is NavItem => item !== null)
  const featureGroups = [
    {
      label: 'Discover',
      icon: <IconSparkles className="h-5 w-5 shrink-0" />,
      items: navItems(proItem('search'), proItem('day'), proItem('replay'), proItem('reflect'))
    },
    {
      label: 'Work',
      icon: <IconBriefcase className="h-5 w-5 shrink-0" />,
      items: navItems(
        proItem('meetings'),
        proItem('actions'),
        proItem('entities'),
        proItem('notes'),
        {
          label: FEATURE_NAMES.projects,
          icon: <IconFolders className="h-5 w-5 shrink-0" />,
          view: 'projects' as ViewMode
        },
        {
          label: FEATURE_NAMES.chat,
          icon: <IconMessageCircle className="h-5 w-5 shrink-0" />,
          view: 'memory-chat' as ViewMode
        },
        proItem('explore'),
        proItem('tasks'),
        proItem('voice'),
        proItem('scribe'),
        proItem('video')
      )
    },
    {
      label: 'Private Data',
      icon: <IconShieldLock className="h-5 w-5 shrink-0" />,
      items: navItems(proItem('vault'), proItem('clipboard'), proItem('devices'))
    },
    {
      label: 'System',
      icon: <IconTool className="h-5 w-5 shrink-0" />,
      items: navItems(
        {
          label: FEATURE_NAMES.connectors,
          icon: <IconPlug className="h-5 w-5 shrink-0" />,
          view: 'connectors' as ViewMode
        },
        {
          label: 'Models',
          icon: <IconDownload className="h-5 w-5 shrink-0" />,
          view: 'models' as ViewMode
        },
        {
          label: 'Gateway',
          icon: <IconServer2 className="h-5 w-5 shrink-0" />,
          view: 'gateway' as ViewMode
        },
        proItem('notifications')
      )
    }
  ]
  // What you picked in onboarding leads, in pick order; each row moves there, so nothing is lost.
  // Models ends the list: every pick runs on a model, and inside the collapsed System group a new
  // person never found it.
  const pickedItems = [
    ...picked,
    ...(picked.length && !picked.includes('models') ? ['models'] : [])
  ].flatMap((view) =>
    featureGroups.flatMap((group) => group.items).filter((item) => item.view === view)
  )
  const navigationGroups = [
    ...(pickedItems.length
      ? [
          {
            label: 'Your picks',
            icon: <IconStar className="h-5 w-5 shrink-0" />,
            items: pickedItems
          }
        ]
      : []),
    ...featureGroups.map((group) => ({
      ...group,
      items: group.items.filter((item) => !pickedItems.includes(item))
    }))
  ].filter((group) => group.items.length > 0)
  const navigationItems = navigationGroups.flatMap((group) => group.items)
  // What it does for you: its own sidebar row under Back, and a screen the palette finds.
  const guideNav: NavItem = {
    label: 'What it does for you',
    icon: <IconInfoCircle className="h-5 w-5 shrink-0" />,
    view: 'guide'
  }
  const bottomNav: { label: string; icon: React.ReactNode; view: ViewMode; locked?: boolean }[] = [
    {
      label: 'Settings',
      icon: <IconSettings className="h-5 w-5 shrink-0" />,
      view: 'settings' as ViewMode
    }
  ]
  // One way in to a screen, used by the sidebar and by the command palette: switching screens also
  // drops whatever row was selected in the old one, so a stale detail pane never rides along.
  const goToView = (view: ViewMode, subroute: string | null = null): void => {
    // A hover-opened rail lies over the screen: once a place is picked it folds away, so the
    // screen it opened is free to use without first moving the pointer off the rail.
    setSidebarHovered(false)
    navigateTo(view, () => {
      setNavigationSubroute(isInternalTabView(view) ? subroute : null)
      setSettingsSection(view === 'settings' ? subroute : null)
      setSelectedSessionId(null)
      setSelectedEntityId(null)
      setReplayTarget(null)
    })
  }
  // An "Open …" picked in onboarding's guide lands there once, after model setup.
  useEffect(() => {
    const view = localStorage.getItem(ONBOARDING_OPEN_KEY)
    if (!view) return
    localStorage.removeItem(ONBOARDING_OPEN_KEY)
    goToView(view as ViewMode)
    // Once, on the first render after onboarding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const renderNavItem = (item: {
    label: string
    icon: React.ReactNode
    view: ViewMode
    locked?: boolean
  }): React.ReactElement => {
    const active = viewMode === item.view
    const notificationCount = item.view === 'notifications' ? unreadCount + externalUnreadCount : 0
    const notificationCountLabel = notificationCount > 9 ? '9+' : String(notificationCount)
    return (
      <button
        key={item.view}
        onClick={() => goToView(item.view)}
        aria-label={item.label}
        title={!sidebarOpen ? item.label : undefined}
        data-slot="button"
        className={navRowClass(sidebarOpen, active)}
      >
        {/* One highlight across the rail: it glides from the old item to the new one. */}
        <NavHighlight
          active={active}
          group="sidebar"
          className="bg-[rgb(var(--og-rgb-primary)/0.12)] shadow-[inset_0_0_0_1px_rgb(var(--og-rgb-primary)/0.16)]"
        />
        <span
          className={cn(
            'relative z-10 flex shrink-0 transition-[scale,rotate,filter] duration-500 ease-[cubic-bezier(0.34,1.56,0.64,1)] group-hover/nav:-rotate-6 group-hover/nav:scale-110 group-active/nav:scale-95 motion-reduce:transition-none',
            active && 'drop-shadow-[0_0_6px_rgb(var(--og-rgb-primary)/0.55)]'
          )}
        >
          {item.icon}
        </span>
        {sidebarOpen && (
          <span className="relative z-10 flex-1 text-left whitespace-pre">{item.label}</span>
        )}
        {item.view === 'explore' && GodBadge && (
          <GodBadge open={viewMode === 'explore'} compact={!sidebarOpen} />
        )}
        {notificationCount > 0 && (
          <span
            aria-label={`${notificationCount} unread notifications`}
            className={cn(
              'z-10 flex h-4 min-w-4 items-center justify-center border border-green-500 bg-green-500 px-1 font-mono text-xs leading-none text-black',
              sidebarOpen ? 'relative' : 'absolute right-0 top-0'
            )}
          >
            {notificationCountLabel}
          </span>
        )}
        {sidebarOpen && item.locked && (
          <IconLock
            className="relative z-10 h-3.5 w-3.5 shrink-0 text-neutral-400/60"
            title={proFeatureComingSoon(item.view, currentPlatform(), true) ? 'Coming soon' : 'Pro'}
          />
        )}
      </button>
    )
  }

  return (
    <div className="relative h-screen w-full overflow-hidden">
      <StartupNotice />
      <EmbeddingRebuildNotice />
      <CommandPalette
        onOpenHit={handleOpenHit}
        onSeeAll={openSearch}
        /* The sidebar IS the list of screens - the palette searches that, never a second copy. */
        screens={[
          ...[guideNav, ...navigationItems, ...bottomNav].map(({ label, view, locked }) => ({
            label,
            view,
            locked
          })),
          ...internalTabPaletteScreens([...navigationItems, ...bottomNav]),
          ...drawnSettingsDestinations(SETTINGS_DESTINATIONS)
        ]}
        onGoTo={(view, subroute) => {
          goToView(view as ViewMode, subroute)
          setSidebarHovered(false)
        }}
      />
      {/* Recording indicator — auto-records detected meetings; always visible. */}
      {(rec.recording || rec.busy) && (
        <button
          onClick={() =>
            rec.warningSecondsLeft > 0 ? rec.keepAlive() : rec.recording && rec.stop()
          }
          className="absolute left-1/2 top-4 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-red-500/40 bg-neutral-900/95 px-4 py-2 font-mono text-xs text-neutral-200 shadow-xl backdrop-blur hover:border-red-500"
        >
          {rec.busy ? (
            <>
              <IconLoader2 className="h-3.5 w-3.5 animate-spin text-neutral-400" /> Transcribing
              meeting…
            </>
          ) : rec.warningSecondsLeft > 0 ? (
            <>
              <span className="h-2 w-2 animate-pulse rounded-full bg-amber-400" />
              Stopping in {rec.warningSecondsLeft}s - click to keep, or rejoin the meeting
            </>
          ) : (
            <>
              <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
              Recording{' '}
              {rec.platform === 'zoom'
                ? 'Zoom'
                : rec.platform === 'teams'
                  ? 'Teams'
                  : rec.platform === 'meet'
                    ? 'Meet'
                    : 'meeting'}{' '}
              · {Math.floor(rec.elapsed / 60)}:{String(rec.elapsed % 60).padStart(2, '0')} · click
              to stop
            </>
          )}
        </button>
      )}
      {/* Update ready — a new version downloaded and is staged. The button drives
          the install (quit + swap + relaunch); a plain quit/force-kill would leave
          it unapplied. */}
      {(updateReady || keptEngineReady) && (
        <div className="absolute right-4 top-4 z-50 flex flex-col items-end gap-2">
          {updateReady && (
            <div className="flex items-center gap-3 rounded-md border border-green-500/40 bg-neutral-900/95 px-4 py-2 font-mono text-xs text-neutral-200 shadow-xl backdrop-blur">
              <IconDownload className="h-4 w-4 text-green-500" />
              <span>Update {updateReady} is ready</span>
              <button
                onClick={async () => {
                  setInstalling(true)
                  try {
                    await window.api.installUpdate()
                  } catch {
                    // quitAndInstall normally never returns (the app exits). If it
                    // rejects, unlock the button so the user can retry.
                    setInstalling(false)
                    addNotification({
                      type: 'info',
                      title: 'Update restart failed',
                      message: 'Try again from the update banner.'
                    })
                  }
                }}
                disabled={installing}
                className="flex items-center gap-1 rounded-sm border border-green-500/50 bg-green-500/10 px-3 py-1 text-emerald-400 hover:bg-green-500/20 disabled:opacity-60"
              >
                {installing ? (
                  <>
                    <IconLoader2 className="h-3.5 w-3.5 animate-spin" /> Restarting…
                  </>
                ) : (
                  'Restart to update'
                )}
              </button>
            </div>
          )}
          {/* A newer llama.cpp for the gateway's kept models. They keep serving on the old one
              until the person restarts them, so no answer is cut off. */}
          {keptEngineReady && (
            <div className="flex items-center gap-3 rounded-md border border-green-500/40 bg-neutral-900/95 px-4 py-2 font-mono text-xs text-neutral-200 shadow-xl backdrop-blur">
              <IconDownload className="h-4 w-4 text-green-500" />
              <span>Engine update ready for kept models</span>
              <button
                onClick={async () => {
                  setRestartingKept(true)
                  try {
                    await window.api.restartKeepLoadedModels()
                    setKeptEngineReady(false)
                  } catch {
                    addNotification({
                      type: 'info',
                      title: 'Kept models did not restart',
                      message: 'Try again from the update card.'
                    })
                  } finally {
                    setRestartingKept(false)
                  }
                }}
                disabled={restartingKept}
                className="flex items-center gap-1 rounded-sm border border-green-500/50 bg-green-500/10 px-3 py-1 text-emerald-400 hover:bg-green-500/20 disabled:opacity-60"
              >
                {restartingKept ? (
                  <>
                    <IconLoader2 className="h-3.5 w-3.5 animate-spin" /> Restarting…
                  </>
                ) : (
                  'Restart models'
                )}
              </button>
            </div>
          )}
        </div>
      )}
      {/* The background is the library LivingField (mounted in main.tsx): one breathing layer
          under every screen, so nothing here may paint an opaque or competing backdrop. */}

      <div className="flex h-full relative z-10">
        {/* The rail keeps its 60px place in the row. Opened by hover it widens over the screen
            instead of pushing it, so the workspace is not laid out again on every frame of the
            width spring. Pinned, it takes its full width in the row. */}
        <div className={cn('relative h-full shrink-0', !sidebarPinned && 'w-[60px]')}>
          <Sidebar open={sidebarOpen} setOpen={setSidebarHovered}>
            <SidebarBody
              role="navigation"
              aria-label="Primary navigation"
              aria-expanded={sidebarOpen}
              className={cn(
                'justify-between gap-3 bg-neutral-900/80 backdrop-blur-xl border-r border-neutral-800',
                !sidebarPinned && 'absolute inset-y-0 left-0 z-40'
              )}
              onMouseEnter={() => setSidebarHovered(true)}
              onMouseLeave={() => setSidebarHovered(false)}
              onFocusCapture={() => setSidebarHovered(true)}
              onBlurCapture={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setSidebarHovered(false)
              }}
            >
              <div className="flex min-h-0 flex-1 flex-col">
                {/* The rail expands only while hovered or keyboard-focused. */}
                <div
                  className={cn('flex items-center py-2', sidebarOpen ? 'gap-2' : 'justify-center')}
                >
                  <img src={logo} alt="Off Grid AI" className="h-8 w-8 shrink-0 rounded-lg" />
                  {sidebarOpen ? (
                    <span className="flex-1 text-left font-semibold text-white whitespace-pre">
                      Off Grid AI
                    </span>
                  ) : null}
                </div>

                {/* Back / forward — a distinct control (filled), available everywhere (⌘[ / ⌘]) */}
                <div
                  className={cn(
                    'mt-3 flex h-9 shrink-0 items-center gap-1',
                    !sidebarOpen && 'justify-center'
                  )}
                >
                  {sidebarOpen && (
                    <SidebarPinButton pinned={sidebarPinned} onToggle={toggleSidebarPinned} />
                  )}
                  <button
                    onClick={navigateBack}
                    disabled={!canGoBack}
                    aria-label="Back"
                    title={`Back (${primaryModifier()}+[)`}
                    data-slot="button"
                    className={cn(
                      'flex items-center justify-center gap-1 rounded-lg border border-neutral-800 bg-neutral-800/40 text-neutral-300 hover:border-neutral-700 hover:bg-neutral-800 hover:text-white disabled:opacity-30 disabled:hover:bg-neutral-800/40',
                      sidebarOpen ? 'flex-1 px-2 py-2' : 'h-9 w-9'
                    )}
                  >
                    <IconArrowLeft className="h-4 w-4 shrink-0" />
                  </button>
                  {sidebarOpen && (
                    <button
                      onClick={navigateForward}
                      disabled={!canGoForward}
                      aria-label="Forward"
                      title={`Forward (${primaryModifier()}+])`}
                      data-slot="button"
                      className="flex items-center justify-center rounded-lg border border-neutral-800 bg-neutral-800/40 px-2 py-2 text-neutral-300 hover:border-neutral-700 hover:bg-neutral-800 hover:text-white disabled:opacity-30 disabled:hover:bg-neutral-800/40"
                    >
                      <IconArrowRight className="h-4 w-4 shrink-0" />
                    </button>
                  )}
                </div>
                {/* What it does for you: a sidebar row under Back, so it is always there and its icon
                  stays put when the rail opens on hover, like every other row. */}
                <div className="mt-1 flex w-full shrink-0 flex-col">{renderNavItem(guideNav)}</div>

                {/* Navigation (scrolls; Settings is pinned to the bottom) */}
                <div
                  className={cn(
                    // Side padding (offset by the negative margin) keeps the selected row's glow
                    // inside this scroll area's clip instead of cut at the edges.
                    'mt-5 -mx-4 flex flex-1 flex-col overflow-y-auto overflow-x-hidden px-4',
                    !sidebarOpen && 'sidebar-nav-scroll-collapsed'
                  )}
                >
                  {/* Kept at both widths so expanding on hover never shifts the item under the cursor. */}
                  <div
                    aria-hidden={!sidebarOpen}
                    className={cn(
                      'px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-neutral-500',
                      !sidebarOpen && 'invisible'
                    )}
                  >
                    Menu
                  </div>
                  <SidebarNavigationMenu
                    // Picks appearing or going away start the sections afresh.
                    key={pickedItems.length ? 'picks' : 'all'}
                    activeView={viewMode}
                    expanded={sidebarOpen}
                    groups={navigationGroups}
                    renderItem={renderNavItem}
                    // With picks, only they start open: the rest is one click away, not in the way.
                    initiallyOpen={pickedItems.length ? ['Your picks'] : undefined}
                  />
                </div>
              </div>

              {/* Pinned bottom */}
              {/* neutral-800 is the surface token, theme-aware on its own - neutral-200 is the TEXT
                token, which drew a hard black rule here in light mode. See navRowClass. */}
              <div className="flex flex-col gap-1 border-t border-neutral-800 pt-2">
                <ModelStatusDot
                  open={sidebarOpen}
                  onClick={() => {
                    navigateTo('settings', () => {
                      setNavigationSubroute(null)
                      setSettingsSection('setup')
                      setSettingsNavigationKey((key) => key + 1)
                    })
                  }}
                />
                <NavThemeToggle expanded={sidebarOpen} />
                {bottomNav.map(renderNavItem)}
                {/* Cross-sell to the companion phone app — opens the /mobile page
                  (App Store + Google Play). Mirrors mobile's link back to desktop. */}
                <button
                  onClick={() => openExternal(withUtm(OFF_GRID_MOBILE_URL, 'mobile-nav'))}
                  aria-label="Mobile app"
                  title={!sidebarOpen ? 'Get the mobile app' : undefined}
                  data-slot="button"
                  className={navRowClass(sidebarOpen)}
                >
                  <IconDeviceMobile className="h-5 w-5 shrink-0" />
                  {sidebarOpen && (
                    <span className="flex-1 text-left whitespace-pre">Mobile app</span>
                  )}
                  {sidebarOpen && (
                    <IconExternalLink className="h-3.5 w-3.5 shrink-0 text-neutral-400/60" />
                  )}
                </button>
              </div>
            </SidebarBody>
          </Sidebar>
        </div>

        <div className="min-w-0 flex-1" data-testid="main-workspace">
          <div className="flex h-full flex-col overflow-hidden">
            {/* Content Area */}
            <div className="flex-1 overflow-hidden" data-route-host>
              <ScreenTransition
                screenKey={
                  viewMode === 'chats' && selectedSessionId
                    ? `chat-detail-${selectedSessionId}`
                    : viewMode
                }
                // No padding here: every screen renders in PageShell, which owns the gutters.
                className="h-full"
              >
                {viewMode === 'chats' && selectedSessionId ? (
                  <ChatDetail
                    sessionId={selectedSessionId}
                    onBack={handleBack}
                    onSelectEntity={(entityId) => {
                      navigateTo('entities', () => {
                        setSelectedEntityId(entityId)
                        setSelectedSessionId(null)
                      })
                    }}
                  />
                ) : (
                  <>
                    {proFeatureComingSoon(viewMode, currentPlatform(), true) ? (
                      <UpgradeScreen variant="coming-soon" feature={getProFeature(viewMode)} />
                    ) : viewMode === 'explore' ? (
                      // God is Pro: a free build shows what it does and how to get it.
                      isPro ? (
                        GodScreen ? (
                          <GodScreen
                            onRunPreset={handleRunPreset}
                            chat={{
                              onNavigateToAction: (actionId) =>
                                handleProNavigate({ view: 'actions', actionId }),
                              onNavigateToChat: handleOpenConversation,
                              onNavigateToMeeting: (meetingId) =>
                                handleProNavigate({ view: 'meetings', meetingId }),
                              onNavigateToEntity: handleSelectEntity,
                              onSeekReplay: (ts) =>
                                navigateTo('replay', () => setReplayTarget(ts || Date.now())),
                              onOpenSkillPreset: handleOpenSkillPreset,
                              onOpenConnectors: () => navigateTo('connectors'),
                              onTaskDetailModeChange: setTaskDetailSidebarMode
                            }}
                          />
                        ) : null
                      ) : (
                        <UpgradeScreen feature={getProFeature('explore')} />
                      )
                    ) : viewMode === 'memory-chat' && chatPanes ? (
                      // Split chat is still the Chat page: the shell's header, panes on its gutters.
                      <PageShell fill title="Chat" className="bg-neutral-950">
                        <div
                          className={`grid min-h-0 flex-1 gap-px bg-neutral-800 ${chatPanes.length >= 5 ? 'grid-cols-3 grid-rows-2' : chatPanes.length === 4 ? 'grid-cols-2 grid-rows-2' : chatPanes.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}`}
                        >
                          {chatPanes.map((_, index) => {
                            // The split controls live in the top-right pane: its header ends at the
                            // window's edge, so they stay put when panes are added or removed.
                            const controls =
                              index === (chatPanes.length === 4 || chatPanes.length === 2 ? 1 : 2)
                            return (
                              <div
                                key={index}
                                data-chat-pane={`pane-${index}`}
                                // Contains fixed-position panels (artifacts) so they open within the pane.
                                className="relative flex min-h-0 min-w-0 flex-col overflow-hidden bg-neutral-950 [contain:layout_paint]"
                              >
                                <MemoryChat
                                  paneKey={`pane-${index}`}
                                  split
                                  onToggleSplit={controls ? toggleChatSplit : undefined}
                                  broadcast={chatBroadcast}
                                  onToggleBroadcast={controls ? toggleChatBroadcast : undefined}
                                  paneCount={controls ? chatPanes.length : undefined}
                                  onPaneCountChange={controls ? setChatPaneCount : undefined}
                                  onNavigateToAction={(actionId) =>
                                    handleProNavigate({ view: 'actions', actionId })
                                  }
                                  onNavigateToChat={handleOpenConversation}
                                  onNavigateToMeeting={(meetingId) =>
                                    handleProNavigate({ view: 'meetings', meetingId })
                                  }
                                  onNavigateToEntity={handleSelectEntity}
                                  onOpenProject={(id) => {
                                    navigateTo('projects', () => setSelectedProjectId(id))
                                  }}
                                  onSeekReplay={(ts) => {
                                    navigateTo('replay', () => setReplayTarget(ts || Date.now()))
                                  }}
                                  onOpenSkillPreset={handleOpenSkillPreset}
                                  onOpenConnectors={() => navigateTo('connectors')}
                                  onOpenAssistantUpgrade={() => navigateTo('tasks')}
                                  openTarget={index === 0 ? chatTarget : null}
                                  onTargetConsumed={() => setChatTarget(null)}
                                />
                              </div>
                            )
                          })}
                        </div>
                        {chatBroadcast && (
                          // The first pane renders its own composer here (see MemoryChat).
                          <div
                            id={SHARED_COMPOSER_SLOT_ID}
                            data-testid="chat-broadcast-composer"
                            className="border-t border-neutral-800 p-3"
                          />
                        )}
                      </PageShell>
                    ) : viewMode === 'memory-chat' ? (
                      <MemoryChat
                        onToggleSplit={toggleChatSplit}
                        onNavigateToAction={(actionId) =>
                          handleProNavigate({ view: 'actions', actionId })
                        }
                        onNavigateToChat={handleOpenConversation}
                        onNavigateToMeeting={(meetingId) =>
                          handleProNavigate({ view: 'meetings', meetingId })
                        }
                        onNavigateToEntity={handleSelectEntity}
                        onOpenProject={(id) => {
                          navigateTo('projects', () => setSelectedProjectId(id))
                        }}
                        onSeekReplay={(ts) => {
                          navigateTo('replay', () => setReplayTarget(ts || Date.now()))
                        }}
                        onOpenSkillPreset={handleOpenSkillPreset}
                        onOpenConnectors={() => navigateTo('connectors')}
                        onOpenAssistantUpgrade={() => navigateTo('tasks')}
                        openTarget={chatTarget}
                        onTargetConsumed={() => setChatTarget(null)}
                        onTaskDetailModeChange={setTaskDetailSidebarMode}
                      />
                    ) : viewMode === 'tasks' ? (
                      TaskWorkspace ? (
                        <PageShell
                          fill
                          title="Tasks"
                          actions={<div ref={setTaskHeaderActions} className="flex items-center" />}
                        >
                          <TaskWorkspace
                            standalone
                            headerActions={taskHeaderActions}
                            onDetailModeChange={setTaskDetailSidebarMode}
                          />
                        </PageShell>
                      ) : (
                        <UpgradeScreen feature={getProFeature(viewMode)} />
                      )
                    ) : viewMode === 'models' ? (
                      <ModelsScreen
                        navigationSubroute={navigationSubroute}
                        onNavigateSubroute={setNavigationSubroute}
                      />
                    ) : viewMode === 'projects' ? (
                      <ProjectsScreen
                        onOpenChat={handleOpenProjectChat}
                        selectedProjectId={selectedProjectId}
                        onSelectProject={setSelectedProjectId}
                      />
                    ) : viewMode === 'connectors' ? (
                      <ConnectorsScreen />
                    ) : viewMode === 'gateway' ? (
                      <GatewayScreen />
                    ) : viewMode === 'guide' ? (
                      <FeatureGuide isPro={isPro} onOpen={(view) => goToView(view)} />
                    ) : viewMode === 'settings' ? (
                      <Settings
                        key={settingsNavigationKey}
                        activeSection={settingsSection}
                        onSectionChange={setSettingsSection}
                      />
                    ) : isPro && !proReady ? (
                      <div className="flex h-full items-center justify-center" role="status">
                        <IconLoader2 className="h-5 w-5 animate-spin text-neutral-500" />
                        <span className="sr-only">Loading Pro features</span>
                      </div>
                    ) : !isPro ? (
                      <UpgradeScreen feature={getProFeature(viewMode)} />
                    ) : (
                      // Pro tabs: render through the pro view-router when active,
                      // otherwise show the upgrade writeup for that feature.
                      // Context carries event callbacks; the router does not read their refs.

                      (renderProView(viewMode, {
                        setView: (v) => navigateTo(v as ViewMode),
                        onNavigate: handleProNavigate,
                        navigationSubroute,
                        setNavigationSubroute,
                        navigateBack,
                        replayTarget,
                        meetingTarget,
                        meetingEventTarget,
                        actionTarget,
                        approvalTarget,
                        calendarEventTarget,
                        actionsMode,
                        actionsEntity,
                        searchQuery,
                        onSearchQueryChange: setSearchQuery,
                        searchSources,
                        onSearchSourcesChange: setSearchSources,
                        searchSort,
                        onSearchSortChange: setSearchSort,
                        selectedEntityId,
                        rec,
                        onSelectEntity: handleSelectEntity,
                        onOpenHit: handleOpenHit,
                        openChatOwner: handleOpenChatOwner
                      } satisfies ProViewContext) ?? (
                        <UpgradeScreen feature={getProFeature(viewMode)} />
                      ))
                    )}
                  </>
                )}
              </ScreenTransition>
            </div>
          </div>
        </div>
      </div>
      <AnimatePresence>
        {activeModelsOpen && <ModelPicker onClose={() => setActiveModelsOpen(false)} />}
        {modelSettingsOpen && (
          <SettingsPanel
            key={modelSettingsTab}
            initialTab={modelSettingsTab}
            onClose={() => setModelSettingsOpen(false)}
          />
        )}
      </AnimatePresence>
      {TaskFloatingView ? <TaskFloatingView /> : null}
      {GodRoot ? <GodRoot isOpen={viewMode === 'explore'} open={openGod} /> : null}
      {AppRoot ? <AppRoot /> : null}
    </div>
  )
}

const SIDEBAR_PINNED_KEY = 'sidebar_pinned'

function SidebarPinButton({
  pinned,
  onToggle
}: Readonly<{ pinned: boolean; onToggle: () => void }>): React.JSX.Element {
  const Icon = pinned ? PushPinSlash : PushPin
  return (
    <button
      onClick={onToggle}
      aria-label={pinned ? 'Unpin sidebar' : 'Pin sidebar'}
      aria-pressed={pinned}
      title={pinned ? 'Unpin: open on hover' : 'Pin: keep the sidebar open'}
      data-slot="button"
      data-size="icon"
      className={cn(
        'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-neutral-800 bg-neutral-800/40 hover:border-neutral-700 hover:bg-neutral-800 hover:text-white',
        pinned ? 'text-green-500' : 'text-neutral-400'
      )}
    >
      <Icon className="h-4 w-4 shrink-0" />
    </button>
  )
}

function readSidebarPinned(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_PINNED_KEY) === 'true'
  } catch {
    return false
  }
}

function writeSidebarPinned(pinned: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_PINNED_KEY, pinned ? 'true' : 'false')
  } catch {
    // A private window forgets the choice; the sidebar remains usable.
  }
}

function App(): React.JSX.Element | null {
  // Onboarding runs FIRST — before the model/permission gate — so a new user sees
  // the intro, then goes straight to model selection (handled by PermissionGate).
  // The flag lives in browser storage, which can be lost while the profile's chats and models stay.
  // Without the flag, ask main: a profile that already holds them is onboarded, and gets the flag back.
  const [onboarded, setOnboarded] = useState<boolean | null>(() =>
    localStorage.getItem('onboarding_completed') === 'true' ? true : null
  )
  useEffect(() => {
    if (onboarded !== null) return
    let current = true
    void window.api
      .hasUserData()
      .catch(() => false)
      .then((hasData) => {
        if (!current) return
        if (hasData === true) {
          // Storage that cannot be written still lets the person in; main is asked again next time.
          try {
            localStorage.setItem('onboarding_completed', 'true')
          } catch (error) {
            console.warn('[onboarding] could not save the onboarded flag', error)
          }
        }
        setOnboarded(hasData === true)
      })
    return () => {
      current = false
    }
  }, [onboarded])
  if (onboarded === null) return null
  if (!onboarded) return <Onboarding onComplete={() => setOnboarded(true)} />

  return (
    <RendererEntitlementProvider>
      <AnalyticsPrompt />
      <PerformancePackGate>
        <PermissionGate>
          <NotificationProvider>
            <ToastProvider>
              <TranscriptionFallbackNotice />
              <UnfinishedUpdateNotice />
              <VoiceOfferNotice />
              <AppContent />
            </ToastProvider>
          </NotificationProvider>
        </PermissionGate>
      </PerformancePackGate>
    </RendererEntitlementProvider>
  )
}

export default App
