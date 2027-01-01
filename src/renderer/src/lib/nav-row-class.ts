import { cn } from './utils'

// One rule for the look of EVERY sidebar row - nav items, the model-status row, the theme
// switch, the mobile-app link. The Tailwind palette is remapped onto the theme-aware --og-* tokens in assets/main.css,
// so these classes already flip with data-theme and no `dark:` variant belongs here: `dark:` is
// Tailwind's own prefers-color-scheme media query, a SECOND source of truth for the theme that
// disagrees with data-theme whenever the app theme and the OS theme differ.
// The tell that made this visible: neutral-900 is a SURFACE token here (#f5f5f5 in light), not a
// text token, so `hover:text-neutral-900` painted the label near-white on a near-white row.
export const navRowClass = (expanded: boolean, active = false): string =>
  cn(
    'group/nav relative isolate flex items-center gap-3 rounded-lg py-2 text-sm',
    expanded ? 'px-3' : 'justify-center px-0',
    active ? 'text-emerald-400' : 'text-neutral-400 hover:bg-neutral-500/10 hover:text-white'
  )
