import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { afterScroll, scrollsUp, type ScrollMetrics } from '../lib/scroll-follow'

/** How long after a wheel notch, a swipe or a key a move of the view is still that input's doing. */
const INPUT_MOVES_FOR_MS = 600
const MIDDLE_BUTTON = 1

/**
 * Keeps a growing list at its newest line until the person scrolls up, and again once they come
 * back down. What the person did decides, not where the view is: while an answer streams in, its
 * height changes all the time, and the browser moves the view by itself when it gets shorter.
 */
export function useFollowLatest(
  areaRef: RefObject<HTMLDivElement | null>,
  endRef: RefObject<HTMLDivElement | null>
): {
  /** The person is away from the newest line, so a way back to it is offered. */
  away: boolean
  /** Go to the newest line and follow it from now on. */
  toLatest: (behavior?: ScrollBehavior) => void
  /** New words landed: go to them, unless the person has moved away. */
  keepUp: () => void
  /** Follow from the next message on, without moving yet: another chat is being opened. */
  followAgain: () => void
  /** The person asked to see something further up: a match of the chat's search. */
  stopFollowing: () => void
  onScroll: () => void
} {
  const following = useRef(true)
  const [away, setAway] = useState(false)
  const last = useRef<ScrollMetrics | null>(null)
  const inputUntil = useRef(0)
  const held = useRef(false)

  const follow = useCallback((next: boolean): void => {
    following.current = next
    setAway(!next)
  }, [])
  const measure = useCallback((): ScrollMetrics | null => {
    const area = areaRef.current
    return (
      area && {
        scrollHeight: area.scrollHeight,
        scrollTop: area.scrollTop,
        clientHeight: area.clientHeight
      }
    )
  }, [areaRef])
  const followAgain = useCallback((): void => follow(true), [follow])
  const stopFollowing = useCallback((): void => follow(false), [follow])
  const toLatest = useCallback(
    (behavior: ScrollBehavior = 'auto'): void => {
      follow(true)
      endRef.current?.scrollIntoView({ block: 'end', behavior })
      last.current = measure()
    },
    [endRef, follow, measure]
  )
  const byPerson = useCallback(
    (): boolean => held.current || performance.now() < inputUntil.current,
    []
  )
  const keepUp = useCallback((): void => {
    // The browser tells of a move with the next frame. On a busy computer new words land before
    // that, and following them would take back every small step of the person's drag.
    const now = measure()
    const untoldMoveUp = now && last.current && now.scrollTop < last.current.scrollTop && byPerson()
    if (untoldMoveUp) follow(false)
    if (following.current) toLatest()
  }, [byPerson, follow, measure, toLatest])
  const onScroll = useCallback((): void => {
    const now = measure()
    if (!now) return
    const next = afterScroll(following.current, last.current, now, byPerson())
    last.current = now
    if (next === 'return') toLatest()
    else follow(next === 'follow')
  }, [byPerson, follow, measure, toLatest])

  useEffect(() => {
    const inArea = (target: EventTarget | null): boolean =>
      target instanceof Node && !!areaRef.current?.contains(target)
    const acted = (): void => {
      inputUntil.current = performance.now() + INPUT_MOVES_FOR_MS
    }
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY < 0 && inArea(event.target)) acted()
    }
    const onTouchMove = (event: TouchEvent): void => {
      if (inArea(event.target)) acted()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (scrollsUp(event)) acted()
    }
    // The scroll bar and a selection dragged past the edge move the view while the button is down;
    // a middle click goes on moving it after the button is let go.
    let middle = false
    const onPointerDown = (event: PointerEvent): void => {
      held.current = inArea(event.target)
      middle = held.current && event.button === MIDDLE_BUTTON
    }
    // No pointerup follows a drag of the scroll bar: the next move without a button says it ended.
    const onPointerEnd = (event: PointerEvent): void => {
      if (!held.current || middle || event.buttons !== 0) return
      held.current = false
      acted()
    }
    const watched = { capture: true, passive: true }
    window.addEventListener('wheel', onWheel, watched)
    window.addEventListener('touchmove', onTouchMove, watched)
    window.addEventListener('keydown', onKeyDown, watched)
    window.addEventListener('pointerdown', onPointerDown, watched)
    window.addEventListener('pointermove', onPointerEnd, watched)
    window.addEventListener('pointerup', onPointerEnd, watched)
    return () => {
      window.removeEventListener('wheel', onWheel, watched)
      window.removeEventListener('touchmove', onTouchMove, watched)
      window.removeEventListener('keydown', onKeyDown, watched)
      window.removeEventListener('pointerdown', onPointerDown, watched)
      window.removeEventListener('pointermove', onPointerEnd, watched)
      window.removeEventListener('pointerup', onPointerEnd, watched)
    }
  }, [areaRef])

  return { away, toLatest, keepUp, followAgain, stopFollowing, onScroll }
}
