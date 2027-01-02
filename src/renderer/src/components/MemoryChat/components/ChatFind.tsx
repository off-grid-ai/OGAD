import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { CaretDown, CaretUp, X } from '@phosphor-icons/react'
import { Input } from '@offgrid/operator-ui/operator/coss/input'
import { Button } from '@renderer/components/ui/button'
import { isMac } from '@renderer/lib/device'
import { findInText } from '@renderer/lib/find-in-text'

const ALL = 'chat-find'
const CURRENT = 'chat-find-current'
/** A streaming reply changes many times a second; search it again this often at most. */
const RESEARCH_MS = 200

/** ⌘F on macOS, where Ctrl+F moves the text cursor; Ctrl+F on Windows and Linux. */
function isFindShortcut(e: KeyboardEvent): boolean {
  const modifier = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
  return modifier && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f'
}

/** The page's highlight of that name. Split chats share it, so each adds and removes only its own. */
function highlight(name: string): Highlight | null {
  if (typeof Highlight === 'undefined' || !('highlights' in CSS)) return null
  const existing = CSS.highlights.get(name)
  if (existing) return existing
  const created = new Highlight()
  if (name === CURRENT) created.priority = 1
  CSS.highlights.set(name, created)
  return created
}

function topOf(range: Range): number {
  const measured = range.getBoundingClientRect as (() => DOMRect) | undefined
  return (measured?.call(range) ?? range.startContainer.parentElement!.getBoundingClientRect()).top
}

/** Find in the open chat: the keys open it, Enter and Shift+Enter step, Esc closes. */
export function ChatFind({
  scrollRef,
  onJump,
  enabled,
  ownsKeys
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  /** The view goes to a match, away from a reply it may be following. */
  onJump: () => void
  enabled: boolean
  /** In the split view, whether this pane is the one the keys are meant for. */
  ownsKeys: () => boolean
}): React.ReactElement | null {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Range[]>([])
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const returnFocus = useRef<HTMLElement | null>(null)

  const close = useCallback(() => {
    setOpen(false)
    setMatches([])
    returnFocus.current?.focus()
  }, [])

  const show = useCallback(
    (range: Range | undefined) => {
      const list = scrollRef.current
      if (!range || !list) return
      const top = topOf(range) - list.getBoundingClientRect().top
      if (top >= 48 && top <= list.clientHeight - 48) return
      onJump()
      list.scrollTop += top - list.clientHeight / 3
    },
    [scrollRef, onJump]
  )

  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || !isFindShortcut(e) || !ownsKeys()) return
      const focused = document.activeElement as HTMLElement | null
      // A terminal uses these keys itself, and a dialog covers the chat.
      if (focused?.closest('.xterm,[role="dialog"]')) return
      e.preventDefault()
      if (focused !== inputRef.current) returnFocus.current = focused
      setOpen(true)
      inputRef.current?.focus()
      inputRef.current?.select()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled, ownsKeys])

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [open])

  // A new search starts at the first match in view, or the closest one above it.
  const search = (text: string): void => {
    setQuery(text)
    const list = scrollRef.current
    const found = list ? findInText(list, text) : []
    const edge = list?.getBoundingClientRect().top ?? 0
    const inView = found.findIndex((range) => topOf(range) >= edge)
    const start = inView === -1 ? Math.max(0, found.length - 1) : inView
    setMatches(found)
    setIndex(start)
    show(found[start])
  }

  // Reopening finds the last words again, and replies still being written are searched as they grow.
  useEffect(() => {
    const list = scrollRef.current
    if (!open || !list) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const again = (): void => {
      timer = null
      setMatches(findInText(list, query))
    }
    again()
    const observer = new MutationObserver(() => {
      timer ??= setTimeout(again, RESEARCH_MS)
    })
    observer.observe(list, { childList: true, subtree: true, characterData: true })
    return () => {
      observer.disconnect()
      if (timer) clearTimeout(timer)
    }
  }, [open, query, scrollRef])

  const current = Math.min(index, Math.max(0, matches.length - 1))

  useEffect(() => {
    const all = highlight(ALL)
    const one = highlight(CURRENT)
    const active = matches[current]
    for (const range of matches) all?.add(range)
    if (active) one?.add(active)
    return () => {
      for (const range of matches) all?.delete(range)
      if (active) one?.delete(active)
    }
  }, [matches, current])

  const step = (by: 1 | -1): void => {
    if (matches.length === 0) return
    const next = (current + by + matches.length) % matches.length
    setIndex(next)
    show(matches[next])
  }

  if (!open) return null
  return (
    <div
      role="search"
      aria-label="Find in this chat"
      className="my-2 mr-4 flex items-center gap-1 self-end rounded-lg border border-border bg-popover p-1 shadow-lg"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
        } else if (
          e.key === 'Enter' &&
          e.target === inputRef.current &&
          !e.nativeEvent.isComposing
        ) {
          e.preventDefault()
          step(e.shiftKey ? -1 : 1)
        }
      }}
    >
      <Input
        ref={inputRef}
        value={query}
        onChange={(e) => search(e.target.value)}
        placeholder="Find in this chat"
        aria-label="Find in this chat"
        className="h-8 w-48"
      />
      <span
        role="status"
        className="min-w-16 px-1 text-center text-xs tabular-nums text-muted-foreground"
      >
        {query.trim()
          ? matches.length
            ? `${current + 1} of ${matches.length}`
            : 'No matches'
          : ''}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8"
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
        disabled={matches.length === 0}
        onClick={() => step(-1)}
      >
        <CaretUp className="h-4 w-4" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8"
        aria-label="Next match"
        title="Next match (Enter)"
        disabled={matches.length === 0}
        onClick={() => step(1)}
      >
        <CaretDown className="h-4 w-4" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8"
        aria-label="Close find"
        title="Close (Esc)"
        onClick={close}
      >
        <X className="h-4 w-4" />
      </Button>
    </div>
  )
}
