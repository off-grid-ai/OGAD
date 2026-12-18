import { getRegisteredSettingsSections } from '../../bootstrap/sectionRegistry'
// Static catalogue of the Pro SETTINGS sections — the settings-screen analogue of
// proCatalog.ts (which does the same for the sidebar nav). Core owns the slot list,
// the render order, and the free-build placeholder copy; the pro package registers
// the REAL section components against these ids via the section-registry seam
// (bootstrap/sectionRegistry). This keeps pro section LOGIC out of the public core
// repo — core carries only the inert placeholder shell and renders whichever slots
// pro has filled.
//
// Free build: each slot with placeholder copy renders a dimmed ProPlaceholder; a
// slot with `placeholder: null` renders nothing until pro registers it, unless core draws its own
// card there (`freeCard`, e.g. "Your Pro plan"). Pro build: core renders the registered section component in the
// slot's position.

export interface ProSettingsSlot {
  /** Matches the id a registered SettingsSection claims when pro is active. */
  id: string
  /** Entrance-animation delay, kept in sync with the surrounding core cards. */
  delay: number
  /** Free-build teaser. null = render nothing when the slot isn't registered. */
  placeholder: { title: string; description: string } | null
  /** Copy shown to an entitled user when a section is unavailable on this platform. */
  comingSoonDescription?: string
  /** Core draws its own working card here until Pro registers the section. */
  freeCard?: boolean
}

// Array order IS the render order in the Settings screen (between "Setup & health"
// and "Data & privacy").
export const PRO_SETTINGS_SLOTS: ProSettingsSlot[] = [
  // Settings › Features: core draws the stars; Pro draws the same card with its switches.
  { id: 'features', delay: 0.12, placeholder: null, freeCard: true },
  {
    id: 'capture',
    delay: 0.14,
    placeholder: {
      title: 'Capture',
      description:
        'See whether screen capture is running, and pause, resume, or restart it - a control that works even if the menu-bar icon is unavailable.'
    }
  },
  {
    id: 'computer-use',
    delay: 0.15,
    placeholder: {
      title: 'Computer use',
      description:
        'Let Off Grid AI complete supervised work in a browser or on your screen while you stay in control.'
    }
  },
  {
    id: 'sync',
    delay: 0.16,
    placeholder: {
      title: 'Device sync',
      description:
        'Pair your computer and your phone and they stay in step - the same chats, projects and model settings on both. A direct encrypted link over your own network; nothing is uploaded.'
    }
  },
  {
    id: 'identity',
    delay: 0.15,
    placeholder: {
      title: 'You',
      description:
        'Tell Off Grid AI who you are so it can attribute your messages, commitments, and calendar - part of the Pro intelligence layer.'
    }
  },
  {
    id: 'proactive',
    delay: 0.18,
    placeholder: {
      title: 'Proactive delivery',
      description:
        'A morning briefing and a heads-up before each meeting - native notifications, even when the window is closed.'
    }
  },
  {
    id: 'secretary',
    delay: 0.22,
    placeholder: {
      title: 'What Off Grid AI has learned',
      description:
        'Preferences distilled from the suggestions you dismiss, fed back to your assistant so it gets sharper over time.'
    }
  },
  // "Your Pro plan": before Pro is on, Settings shows Get Pro and the license-key entry here
  // (ProPlanUnlock), so a buyer always finds where the key goes.
  { id: 'pro-plan', delay: 0.3, placeholder: null, freeCard: true }
]

/** The Settings destinations that land on a card. A slot with no free placeholder draws nothing
 *  until Pro registers it, so the palette offers it only once registered. */
export function drawnSettingsDestinations<T extends { subroute: string }>(
  destinations: readonly T[]
): T[] {
  const registered = new Set(getRegisteredSettingsSections().map(({ id }) => id))
  const drawsNothing = new Set(
    PRO_SETTINGS_SLOTS.filter(
      (slot) => !slot.placeholder && !slot.freeCard && !registered.has(slot.id)
    ).map(({ id }) => id)
  )
  return destinations.filter(({ subroute }) => !drawsNothing.has(subroute))
}
