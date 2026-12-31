import {
  CalendarBlank,
  ChartLineUp,
  Rewind,
  Microphone,
  CheckSquare,
  Graph,
  MagnifyingGlass,
  Broadcast,
  ClipboardText,
  ListChecks,
  Waveform,
  ShieldCheck,
  Devices as DevicesIcon,
  FilmStrip,
  PenNib,
  Notebook
} from '@phosphor-icons/react'
import type { ComponentType } from 'react'
import { GodIcon } from '../GodIcon'
import { currentPlatform, deviceNoun, primaryModifier } from '@renderer/lib/device'
import { quickPasteLabel } from '@offgrid/core/shared/quick-paste-shortcut'
import { isMac, type DevicePlatform } from '@offgrid/core/shared/device'
import { PRO_PURCHASE_URL } from '@offgrid/core/shared/product-links'
import { FEATURE_NAMES as NAME } from '@offgrid/features'

// Static catalogue of the Pro features. This ships in the OPEN build so the free
// app can advertise everything Pro unlocks — the sidebar shows these as locked
// tabs and each opens an UpgradeScreen writeup with the payment CTA. When the
// pro/ submodule is present and activated, the real screens (registered via
// screenRegistry/navRegistry) take over these same routes.

/** Buy Pro: the checkout page. */
export const PRO_PAY_URL = PRO_PURCHASE_URL

/** What buying Pro means. No amount here: the checkout has today's price, in the buyer's currency. */
export const PRO_TERMS =
  'Pay once or monthly. Works on up to 5 devices. Everything runs on your device, with no account.'

/** The jobs the "What it does for you" page groups features by, in page order. */
export const FEATURE_GROUPS = [
  { id: 'write', title: 'Write' },
  { id: 'remember', title: 'Remember' },
  { id: 'meetings', title: 'Meetings and people' },
  { id: 'work', title: 'Get work done' },
  { id: 'create', title: 'Create' },
  { id: 'private', title: 'Your private data' }
] as const
export type FeatureGroup = (typeof FEATURE_GROUPS)[number]['id']

export interface ProFeature {
  /** Route name — matches the route a registered pro screen claims when unlocked. */
  route: string
  label: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  icon: ComponentType<any>
  /** One-line pitch shown under the title. */
  tagline: string
  /** Three or four words: the feature's card on Today's "What you can do" row. */
  card: string
  /** Where the feature sits on the "What it does for you" page. */
  group: FeatureGroup
  /** Upsell paragraph. */
  description: string
  /** Concrete capabilities, shown as a checklist. */
  highlights: string[]
  /**
   * Platforms this feature is tested + supported on — the SINGLE SOURCE OF TRUTH
   * for per-feature availability. macOS (`'darwin'`) is the reference platform and
   * MUST be present on every feature (Pro was built Mac-first). As a feature is
   * ported and verified on another platform, add it here — that one edit flips the
   * feature live everywhere (nav routing, the coming-soon gate, upsell copy), since
   * every surface reads this list through `featureSupportsPlatform`. Do not gate a
   * feature on the platform anywhere else; add the platform here instead.
   */
  platforms: DevicePlatform[]
}

export const PRO_FEATURES: ProFeature[] = [
  {
    route: 'explore',
    label: NAME.assistant,
    icon: GodIcon,
    tagline: 'Your assistant. It knows your day and asks before it acts.',
    card: 'Your private assistant',
    group: 'work',
    description:
      'Chat with it, or say "Ares" and talk. It answers from your memory, accounts and tools, raises what needs you, acts on websites and apps with your approval, and keeps you up to date on what is new in Off Grid AI. Wake-word audio is checked on your device and never saved.',
    highlights: [
      'Chat or voice, wake word "Ares"',
      'Approvals and what needs you',
      'Acts with Web Use and Computer Use'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'video',
    label: NAME.video,
    icon: FilmStrip,
    tagline: 'Turn one sentence into a narrated short film.',
    card: 'Turn a line into film',
    group: 'create',
    description:
      'Describe a story and Off Grid AI writes the shots, keeps the same people in every shot, adds a voice and captions, and renders it on your computer. Your photos go only to the computer that renders, and the Video screen names it.',
    highlights: [
      'One sentence to a storyboard',
      'The same face in every shot',
      'Narration and captions',
      'Renders overnight while you sleep'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'tasks',
    label: NAME.tasks,
    icon: ListChecks,
    tagline: 'See every active run in one place.',
    card: 'Every run in one place',
    group: 'work',
    description:
      'Track running and completed work, open its live view, and respond when a task needs attention.',
    highlights: ['Live task status', 'Saved task history', 'Attention requests in one place'],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'day',
    label: NAME.day,
    icon: CalendarBlank,
    tagline: 'Your day, planned for you.',
    card: 'Your day, planned',
    group: 'remember',
    description:
      'Off Grid AI reads your calendar and what you’ve been working on and lays out your day — what’s next, who you’re meeting, and what’s still open — so you start every morning oriented instead of scrambling.',
    highlights: [
      'A morning briefing built from your real activity',
      'Per-meeting prep: who’s in it and your open items',
      'Priorities surfaced from what you actually did'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'reflect',
    label: NAME.reflect,
    icon: ChartLineUp,
    tagline: 'See where your time really goes.',
    card: 'Where your time goes',
    group: 'remember',
    description:
      'A private, on-device breakdown of your focus — the apps, projects, and people that took your attention — so you can see your week clearly and adjust.',
    highlights: [
      'Daily & weekly mind-share',
      'Focus vs. distraction trends',
      'All computed locally — never uploaded'
    ],
    // Ported to Windows: Reflect adds no capture of its own — it is pure aggregation
    // over observations the capture pipeline already writes, which Replay's port put
    // on Windows and Linux. The whole path (crm/reflect.ts, its IPC, ReflectScreen)
    // carries no platform-native code and reaches SQLite through core getDB.
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'replay',
    label: NAME.replay,
    icon: Rewind,
    tagline: 'Rewind anything you saw.',
    card: 'Rewind what you saw',
    group: 'remember',
    description:
      'Scrub back through your screen history to find that doc, message, or number you know you saw — captured on-device and searchable.',
    highlights: [
      'Timeline of captured frames',
      'Jump straight to the moment',
      'Stays on your machine'
    ],
    // Ported to Windows: the capture pipeline is vision-model-first, so the macOS OCR
    // binary is no longer on the path. Screenshots come from Electron desktopCapturer
    // and the frame store, replay reader and screen carry no platform-native code.
    // Accessibility text is macOS-only enrichment that never gates analysis, so on
    // Windows and Linux use a vision model for frame summaries.
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'meetings',
    label: NAME.meetings,
    icon: Microphone,
    tagline: 'Record & transcribe meetings, locally.',
    card: 'Meetings, written up',
    group: 'meetings',
    description:
      'Capture Zoom, Meet, and Teams calls with system audio + mic and get a private transcript and summary — no cloud meeting bot, and your recordings stay on your device until you share one as a private link that opens in any browser.',
    highlights: [
      'Auto-detects calls',
      'On-device transcription',
      'Searchable transcripts & summaries',
      'Share as a private, encrypted link'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'actions',
    label: NAME.actions,
    icon: CheckSquare,
    tagline: 'To-dos and actions, handled.',
    card: 'To-dos, handled',
    group: 'work',
    description:
      'Off Grid AI extracts the commitments out of your day and your secretary proposes the next step — every action waits in an approval queue, so nothing happens without your say-so.',
    highlights: [
      'Auto-extracted to-dos',
      'Secretary-proposed actions',
      'Approval-gated — you’re always in control'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'entities',
    label: NAME.entities,
    icon: Graph,
    tagline: 'A private graph of your work.',
    card: 'A map of your work',
    group: 'meetings',
    description:
      'Every person, project, and company you touch becomes a record with a synthesized story across your screen activity, meetings, and connectors — your own CRM that builds itself.',
    highlights: [
      'Auto-built people & project records',
      'Cross-source narrative summaries',
      'Relationship graph'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'search',
    label: NAME.search,
    icon: MagnifyingGlass,
    tagline: 'Search everything you’ve ever seen.',
    card: 'Search all you saw',
    group: 'remember',
    description:
      'One search bar across your captured activity, meetings, entities, and connectors — semantic + keyword, all on-device.',
    highlights: ['Unified semantic search', 'Across capture, meetings & connectors', 'Fully local'],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'notifications',
    label: NAME.notifications,
    icon: Broadcast,
    tagline: 'What happened while you were away.',
    card: 'Every notice in one place',
    group: 'work',
    description:
      'Off Grid AI reaches out first — a morning briefing, a heads-up before meetings, files and notices from your other devices — even when the window is closed. Approvals wait in Actions.',
    highlights: [
      'Proactive briefings & meeting prep',
      'File sharing and device notices',
      'Approvals wait in Actions'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'voice',
    label: NAME.dictation,
    icon: Waveform,
    tagline: 'Talk instead of type, fully local.',
    card: 'Talk instead of typing',
    group: 'write',
    description: `Hold ${primaryModifier() === 'Cmd' ? 'Option' : 'Alt'}+Space and speak — Off Grid AI Desktop transcribes on-device with whisper.cpp and pastes the text into whatever app you are in. Tap to toggle, hold to push-to-talk. Every recording and transcript is kept in a searchable library, and you can drop in any audio or video file to transcribe it. Runs in your ${deviceNoun()}'s RAM; your audio and transcripts never leave the device.`,
    highlights: [
      `${primaryModifier() === 'Cmd' ? 'Option' : 'Alt'}+Space push-to-talk or toggle, anywhere`,
      'Paste-at-cursor + a searchable recordings library',
      'Transcribe any audio/video file, all on-device'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'scribe',
    label: NAME.scribe,
    icon: PenNib,
    tagline: 'Every message correct, clear and in your voice.',
    card: 'Clearer writing, any app',
    group: 'write',
    description: `Scribe checks your writing in every text box: your browser, your mail, your chat apps and Off Grid AI itself. It underlines spelling and grammar as you type and fixes them in one click. Select any text to rewrite it, shorten it, change its tone or translate it. It knows your people and projects, so it never flags their names, and rewrites sound like you. It runs on your ${deviceNoun()}; your writing never leaves it.`,
    highlights: [
      'Spelling and grammar fixes as you type, in every app',
      'Rewrite, shorten, change tone or translate any selection',
      'Learns your names and words; runs on-device'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'notes',
    label: NAME.notes,
    icon: Notebook,
    tagline: 'Your notes as plain files you own.',
    card: 'Notes you own',
    group: 'write',
    description: `Notes keeps a Markdown library on your ${deviceNoun()}, and opens your Obsidian vaults as they are. Write in a page view or in Markdown, link notes with [[wikilinks]], and see backlinks and a graph of how they connect. Every version is kept. Dictate into a note and it lands formatted. Chat can find what you wrote. Nothing leaves your ${deviceNoun()}.`,
    highlights: [
      'Opens your Obsidian vaults as they are',
      'Links, backlinks, tags and a graph view',
      'Every version kept; dictation lands formatted'
    ],
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'vault',
    label: NAME.vault,
    icon: ShieldCheck,
    tagline: 'Passwords and secrets, encrypted on this device.',
    card: 'Passwords, locked here',
    group: 'private',
    description:
      'An encrypted KDBX4 vault for web logins, app passwords, API keys, secure notes, and secret files (.env and the like). Your master password and a device-specific key together lock the vault - the file alone is unreadable. Back up the file anywhere; it stays opaque without both factors. Sync to other devices in your Off Grid AI mesh via EasyShare when you are ready.',
    highlights: [
      'AES-256 + Argon2id, device-key bound',
      'Logins, app passwords, API keys, notes, and files',
      'KDBX4 format - compatible with KeePassXC'
    ],
    // First Pro feature ported to Windows: the vault engine is fully cross-platform
    // (KDBX4 via kdbxweb, Argon2id via hash-wasm WASM, BIP39 recovery, device key
    // via node-machine-id) - no macOS-native code. Linux uses the same KDBX4
    // engine and a stable machine id, with the persisted fallback when unavailable.
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'clipboard',
    label: NAME.clipboard,
    icon: ClipboardText,
    tagline: 'Every copy, kept and searchable.',
    card: 'Every copy, kept',
    group: 'remember',
    description: `A local clipboard history that saves what you copy - text, images, and files - with a global hotkey (${quickPasteLabel(currentPlatform())}) quick-paste popup to drop any past copy into whatever app you are in. Stored on-device; what you copy never leaves your machine.`,
    highlights: [
      'Searchable history of text, images & files',
      `${quickPasteLabel(currentPlatform())} quick-paste popup anywhere`,
      'Stored locally in your encrypted database'
    ],
    // The store, popup, and hotkey use Electron on all three desktop platforms.
    // Pro synthesizes paste with osascript, PowerShell, xdotool (X11), or wtype
    // (Wayland, where the compositor supports its virtual keyboard protocol).
    platforms: ['darwin', 'win32', 'linux']
  },
  {
    route: 'devices',
    label: NAME.sync,
    icon: DevicesIcon,
    tagline: 'Your chats, notes and settings, on every device.',
    card: 'Sync across your devices',
    group: 'private',
    description:
      'Pair your computer and phone over your local network to keep chats, projects and model settings in step. Data moves through a direct encrypted connection between your devices. Nothing is uploaded to an Off Grid AI server.',
    highlights: [
      'Chats, projects and model settings stay in step across devices',
      'Known devices reconnect when they return to the network',
      'Direct encrypted transfer on your local network'
    ],
    // LAN sync uses node:net and bonjour-service on all three desktop platforms.
    // Apple proximity is an extra macOS route; Linux and Windows use LAN.
    platforms: ['darwin', 'win32', 'linux']
  }
]

export function getProFeature(route: string): ProFeature | undefined {
  return PRO_FEATURES.find((f) => f.route === route)
}

/**
 * Whether a single Pro feature is tested + supported on a platform. This is the
 * per-feature seam: read a feature's `platforms` list (its single source of truth)
 * rather than a blanket platform rule. Pure + unit-testable.
 * macOS remains supported even if a data entry omits it.
 */
export function featureSupportsPlatform(feature: ProFeature, platform: DevicePlatform): boolean {
  return isMac(platform) || feature.platforms.includes(platform)
}

/**
 * The baseline rule for Pro surfaces that don't (yet) have their own per-feature
 * `platforms` declaration. Registered Settings sections run on each supported
 * desktop platform; an unknown platform keeps the placeholder.
 */
export function proComingSoonHere(platform: DevicePlatform, isPro: boolean): boolean {
  return isPro && platform === 'unknown'
}

/**
 * Apply the platform rule only to registered Pro routes, never core or unknown
 * views — gated PER FEATURE on that feature's `platforms` list. Never fires for
 * free users (they get the upsell). Flip a feature live on a platform by adding it
 * to that feature's `platforms`.
 */
export function proFeatureComingSoon(
  route: string,
  platform: DevicePlatform,
  isPro: boolean
): boolean {
  if (!isPro) {
    return false
  }
  const feature = getProFeature(route)
  if (!feature) {
    return false
  }
  return !featureSupportsPlatform(feature, platform)
}

/**
 * Which view the app should OPEN on. Free users land on Models (they need a model
 * before anything else works); Pro users land on Day — but only where Day is
 * actually available.
 *
 * This lives here, beside the seam, because it is a per-feature platform decision and
 * `platforms` is the single source of truth for those. It previously sat in App.tsx as
 * `isPro && isMac() ? 'day' : 'models'`, which was right only by accident: it agreed
 * with the catalog while Day was macOS-only, and would have stranded a ported Day on
 * Windows — nav and gating would light Day up from `platforms` while the landing
 * screen still asked `isMac()`. Route the decision through the seam so porting a
 * feature never leaves a second place to update.
 *
 * Never land on a locked or unavailable tab.
 */
export function landingView(platform: DevicePlatform, isPro: boolean): 'day' | 'models' {
  const day = getProFeature('day')
  return isPro && day && featureSupportsPlatform(day, platform) ? 'day' : 'models'
}
