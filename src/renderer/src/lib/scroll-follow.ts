// Whether the chat should keep following streamed output to the bottom. The rule: follow until the
// user scrolls up to read, however little, so a stream of tokens can't yank them back down; follow
// again once they come back near the bottom. Pure, so it is unit-tested without a layout engine.

export interface ScrollMetrics {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}

/** Pixels between the current viewport bottom and the content bottom. 0 = pinned to the bottom. */
export function distanceFromBottom(m: ScrollMetrics): number {
  return m.scrollHeight - m.scrollTop - m.clientHeight
}

/** How close to the bottom counts as back at it: a small slack, so nobody has to hit the very end. */
export const FOLLOW_THRESHOLD_PX = 120

/** True when the viewport is at the bottom or nearly so. */
export function shouldFollowBottom(m: ScrollMetrics, threshold = FOLLOW_THRESHOLD_PX): boolean {
  return distanceFromBottom(m) <= threshold
}

/**
 * What a scroll of the view means, given where it was (`before`) and whether the person's wheel,
 * finger, key or pointer was behind it. 'return' = the browser moved the view up by itself, because
 * the content got shorter for a moment: go back to the newest line.
 */
export function afterScroll(
  following: boolean,
  before: ScrollMetrics | null,
  now: ScrollMetrics,
  byPerson: boolean
): 'follow' | 'stay' | 'return' {
  const moved = before ? now.scrollTop - before.scrollTop : 0
  if (!following) return moved > 0 && shouldFollowBottom(now) ? 'follow' : 'stay'
  if (moved < 0 && byPerson) return 'stay'
  if (shouldFollowBottom(now) || moved > 0) return 'follow'
  return before && now.scrollHeight !== before.scrollHeight ? 'return' : 'stay'
}

/** Keys that move the view up, outside a field where they move the cursor. */
export function scrollsUp(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'defaultPrevented' | 'target'>
): boolean {
  if (event.defaultPrevented) return false
  // Going to another control can bring one further up into view, from a field too.
  if (event.key === 'Tab') return true
  const field =
    event.target instanceof Element &&
    event.target.closest('input, textarea, select, [contenteditable="true"]')
  if (field) return false
  return ['PageUp', 'ArrowUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)
}
