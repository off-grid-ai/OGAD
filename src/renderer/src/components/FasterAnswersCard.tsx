import { useCallback, useEffect, useRef, useState } from 'react'
import { LightningIcon, XIcon } from '@phosphor-icons/react'
import { AutoHeight } from '@offgrid/operator-ui/operator/presence'
import { TextMorph } from '@offgrid/operator-ui/operator/motion/text-morph'
import { Button } from './ui/button'
import { IconTip } from './IconTip'
import { track } from '../lib/analytics'
import { deviceNoun } from '../lib/device'
import type { GenerationMetrics } from '../../../shared/generation-metrics'
import {
  canTime,
  feltTheWait,
  type FasterAnswersStatus,
  type TimedAnswer
} from '../../../shared/faster-answers'

/** Sent when the offer is taken up outside the chat, so an open chat picks it up. */
const TAKEN_UP = 'offgrid:faster-answers'

const megabytes = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1e6))} MB`

/** A finished answer from the model on this computer, or null when it can't be compared. */
function timed(metrics: GenerationMetrics | undefined): TimedAnswer | null {
  if (!metrics?.decodeTokensPerSecond || !metrics.completionTokens || metrics.modelName) return null
  return {
    tokensPerSecond: metrics.decodeTokensPerSecond,
    tokens: metrics.completionTokens,
    seconds: metrics.totalSeconds ?? 0
  }
}

/** Their usual speed over several answers. */
function usual(waits: readonly TimedAnswer[]): TimedAnswer {
  const total = (pick: (wait: TimedAnswer) => number): number =>
    waits.reduce((sum, wait) => sum + pick(wait), 0)
  const tokens = total((wait) => wait.tokens)
  return {
    tokens,
    seconds: total((wait) => wait.seconds),
    tokensPerSecond: tokens / total((wait) => wait.tokens / wait.tokensPerSecond)
  }
}

/**
 * "Get faster answers", one row above the message box. It shows only after two answers the person waited for, on a model
 * and computer where it is known to help. A yes does the rest: the download, switching on between answers, and timing
 * the next answers to say what changed.
 */
export function FasterAnswersCard({
  busy,
  metrics
}: {
  /** An answer is being written. */
  busy: boolean
  /** How the newest answer went. */
  metrics: GenerationMetrics | undefined
}): React.JSX.Element {
  const [status, setStatus] = useState<FasterAnswersStatus>({ phase: 'none' })
  /** The answers they waited for since the chat opened: how fast it is now. */
  const [waits, setWaits] = useState<readonly TimedAnswer[]>([])
  const [percent, setPercent] = useState(0)
  const wasBusy = useRef(busy)
  const switching = useRef(false)
  // The bridge is absent in isolated surfaces.
  const api = (window.api as Partial<typeof window.api>).fasterAnswers

  const show = useCallback((next: Promise<FasterAnswersStatus> | undefined): Promise<void> => {
    return Promise.resolve(next).then(
      (value) => value && setStatus(value),
      (error: unknown) => {
        console.warn('[faster-answers]', error)
        setStatus({ phase: 'none' })
      }
    )
  }, [])

  // Pick up where it was: a download or a trial carries on after the chat is closed and opened again.
  useEffect(() => {
    const read = (): void => void show(api?.status())
    read()
    window.addEventListener(TAKEN_UP, read)
    return () => window.removeEventListener(TAKEN_UP, read)
  }, [api, show])

  useEffect(() => {
    const finished = wasBusy.current && !busy
    wasBusy.current = busy
    if (!finished) return
    const latest = timed(metrics)
    const read = latest && canTime(latest) ? show(api?.time(latest)) : Promise.resolve()
    void read.then(() => {
      if (latest && feltTheWait(latest)) setWaits((known) => [...known, latest])
    })
  }, [api, busy, metrics, show])

  const { phase } = status
  useEffect(() => {
    if (phase !== 'getting') return
    return window.api.onModelDownloadProgress((progress) => {
      setPercent(Math.round(progress.percent))
      if (progress.status === 'completed') void show(api?.status())
    })
  }, [api, phase, show])

  useEffect(() => {
    if (phase !== 'ready' || busy || switching.current) return
    switching.current = true
    track('faster_answers', { action: 'finished' })
    void show(api?.turnOn()).finally(() => (switching.current = false))
  }, [api, busy, phase, show])

  // The second one: the first answer ever brings the app's own question about usage data.
  const offered = phase === 'offer' && !busy && waits.length >= 2
  const seen =
    phase === 'offer'
      ? offered
        ? 'shown'
        : null
      : phase === 'faster' || phase === 'not_faster'
        ? phase
        : null
  useEffect(() => {
    if (seen) track('faster_answers', { action: seen })
  }, [seen])

  const accept = (): void => {
    if (status.phase === 'offer') {
      track('faster_answers', { action: 'accepted' })
      if (status.downloadBytes > 0)
        setStatus({ phase: 'getting', downloadBytes: status.downloadBytes, active: true })
      void show(api?.accept(usual(waits)))
    } else if (status.phase === 'getting') {
      setStatus({ ...status, active: true })
      void show(api?.accept())
    }
  }
  const close = (): void => {
    if (phase === 'offer') track('faster_answers', { action: 'not_now' })
    setStatus({ phase: 'none' })
    void show(api?.close(phase === 'offer' ? usual(waits) : undefined))
  }

  const words = wordsFor(status, percent)
  return (
    <AutoHeight>
      {words && (phase !== 'offer' || offered) ? (
        // Padding, not a margin: the height animation drops a margin.
        <div className="pb-2">
          <section
            aria-label="Faster answers"
            data-testid="faster-answers"
            data-phase={phase}
            className="flex items-center gap-3 rounded-xl border border-border/60 bg-card/50 py-2 pl-4 pr-2"
          >
            <LightningIcon className="size-4 shrink-0 text-primary" aria-hidden />
            <p role="status" className="min-w-0 flex-1 text-sm text-foreground">
              {words.title} <span className="text-muted-foreground">{words.line}</span>
            </p>
            {words.action ? (
              <Button
                size="xs"
                className="shrink-0"
                data-testid="faster-answers-action"
                onClick={
                  status.phase === 'not_faster'
                    ? () => {
                        track('faster_answers', { action: 'space_freed' })
                        setStatus({ phase: 'none' })
                        void show(api?.freeSpace())
                      }
                    : accept
                }
              >
                <TextMorph as="span">{words.action}</TextMorph>
              </Button>
            ) : null}
            {phase === 'offer' ? (
              <Button
                size="xs"
                variant="ghost"
                className="shrink-0"
                data-testid="faster-answers-not-now"
                onClick={close}
              >
                Not now
              </Button>
            ) : phase === 'faster' || phase === 'not_faster' ? (
              <IconTip label="Close">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Close"
                  className="shrink-0 text-muted-foreground"
                  onClick={close}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </IconTip>
            ) : null}
          </section>
        </div>
      ) : null}
    </AutoHeight>
  )
}

/** The same offer after "Not now": in the model settings and on the page of the model in use. */
export function FasterAnswersLater({
  className
}: {
  className?: string
}): React.JSX.Element | null {
  const [status, setStatus] = useState<FasterAnswersStatus>({ phase: 'none' })
  const [taken, setTaken] = useState(false)
  const api = (window.api as Partial<typeof window.api>).fasterAnswers
  useEffect(() => {
    let live = true
    void Promise.resolve(api?.status(true)).then(
      (value) => live && value && setStatus(value),
      (error: unknown) => console.warn('[faster-answers]', error)
    )
    return () => {
      live = false
    }
  }, [api])
  if (status.phase !== 'offer') return null
  const words = wordsFor(status, 0)
  const take = (): void => {
    track('faster_answers', { action: 'accepted' })
    setTaken(true)
    const started = api?.accept()
    window.dispatchEvent(new Event(TAKEN_UP))
    // An open chat reads it again once the file is here.
    void started?.finally(() => window.dispatchEvent(new Event(TAKEN_UP)))
  }
  return (
    <section
      aria-label="Faster answers"
      data-testid="faster-answers-later"
      className={`flex items-center gap-3 px-4 py-2 ${className ?? ''}`}
    >
      <LightningIcon className="size-4 shrink-0 text-primary" aria-hidden />
      <p role="status" className="min-w-0 flex-1 text-xs text-foreground">
        {taken ? 'Faster answers are on the way.' : words?.title}{' '}
        <span className="text-muted-foreground">
          {taken ? 'It turns on by itself in your chat.' : words?.line}
        </span>
      </p>
      {taken ? null : (
        <Button
          size="xs"
          className="shrink-0"
          data-testid="faster-answers-later-action"
          onClick={take}
        >
          {words?.action}
        </Button>
      )}
    </section>
  )
}

function wordsFor(
  status: FasterAnswersStatus,
  percent: number
): { title: string; line: string; action?: string } | null {
  switch (status.phase) {
    case 'none':
      return null
    case 'offer':
      return {
        title: 'Get faster answers.',
        line:
          status.downloadBytes > 0
            ? `Same model. It's a ${megabytes(status.downloadBytes)} download.`
            : 'Same model, and nothing to download.',
        action: status.downloadBytes > 0 ? 'Download' : 'Turn on'
      }
    case 'getting':
      return status.active
        ? {
            title: `Downloading, ${percent}% of ${megabytes(status.downloadBytes)}.`,
            line: 'Keep chatting. It turns on by itself.'
          }
        : {
            title: 'The download stopped.',
            line: 'Your chat works as before.',
            action: 'Try again'
          }
    case 'ready':
      return { title: 'Turning on faster answers…', line: 'Your chat stays as it is.' }
    case 'trying':
      return {
        title: 'Faster answers are on.',
        line: "After your next answer, you'll see how much faster it is."
      }
    case 'faster':
      return {
        title: `Answers are ${status.percent}% faster on this ${deviceNoun()}.`,
        line: 'Timed on your own chat.'
      }
    case 'not_faster':
      return {
        title: `It wasn't faster on this ${deviceNoun()}, so it's off again.`,
        line: 'Your model is the same as before.',
        ...(status.spaceBytes > 0 ? { action: `Free up ${megabytes(status.spaceBytes)}` } : {})
      }
  }
}
