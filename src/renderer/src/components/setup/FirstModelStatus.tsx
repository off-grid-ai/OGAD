import { useEffect, useState } from 'react'
import {
  Progress,
  ProgressIndicator,
  ProgressTrack
} from '@offgrid/operator-ui/operator/coss/progress'
import { projectProgress } from '@offgrid/ui'
import { Button } from '../ui/button'
import { TextShimmer } from '@offgrid/operator-ui/operator/text-shimmer'
import { STARTER_CHAT_MODEL_ID, type SetupProgress } from '../../../../shared/setup-contract'
import type { ArrivingDownload } from '../../lib/chat-model-arriving'

const READY_SHOWN_MS = 4_000

// The chat box's line while the first chat model gets ready ("Start chatting" begins it in the
// background). Without it, chat opened with no sign that a model was on its way.
export function FirstModelStatus({
  className = '',
  download = null
}: {
  className?: string
  /** The first chat model's download when setup is not the one running it: it carried on after the
   *  app was closed, or was started on the Models page. */
  download?: ArrivingDownload | null
}): React.ReactElement | null {
  const [setupProgress, setProgress] = useState<SetupProgress | null>(null)
  /** Its own download stopped, so trying again here carries it on. A model that would not start is Settings' to fix. */
  const [canRetry, setCanRetry] = useState(false)

  useEffect(() => {
    const api = window.api as unknown as {
      onSetupProgress?: (cb: (p: SetupProgress) => void) => () => void
    }
    let phase: SetupProgress['phase'] | null = null
    return api.onSetupProgress?.((p) => {
      setCanRetry(
        p.phase === 'error' && phase === 'download' && p.modelId === STARTER_CHAT_MODEL_ID
      )
      phase = p.phase
      setProgress(p)
    })
  }, [])

  const setupIsRunning =
    setupProgress && setupProgress.phase !== 'select' && setupProgress.phase !== 'error'
  const progress: SetupProgress | null =
    download && !setupIsRunning
      ? {
          phase: 'download',
          message: download.waiting ?? `Downloading ${download.modelName ?? 'your chat model'}...`,
          modelId: download.modelId,
          // By its bytes, as the setup card counts it.
          percent:
            projectProgress({
              downloadedBytes: download.downloadedBytes,
              totalBytes: download.totalBytes
            }).percentage ??
            download.percent ??
            0
        }
      : setupProgress

  useEffect(() => {
    if (setupProgress?.phase !== 'done') return
    const timer = setTimeout(() => setProgress(null), READY_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [setupProgress])

  if (!progress || progress.phase === 'select') return null
  if (progress.phase === 'error')
    return (
      <div className={`flex items-center gap-3 font-mono text-xs ${className}`}>
        <p role="alert" className="min-w-0 text-red-400">
          {progress.message}
        </p>
        {canRetry ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setProgress({ phase: 'select', message: '' })
              void window.api.setupQuickStart()
            }}
          >
            Try again
          </Button>
        ) : null}
      </div>
    )
  if (progress.phase === 'done')
    return (
      <p role="status" className={`font-mono text-xs text-green-500 ${className}`}>
        {progress.message}
      </p>
    )

  const downloading = progress.phase === 'download' && typeof progress.percent === 'number'
  return (
    <div role="status" className={`font-mono text-xs text-neutral-400 ${className}`}>
      <div className="flex items-center justify-between gap-3">
        <TextShimmer as="span" className="truncate">
          {progress.message}
        </TextShimmer>
        {downloading ? <span className="shrink-0">{Math.round(progress.percent!)}%</span> : null}
      </div>
      {downloading ? (
        <Progress aria-label="First model download" value={progress.percent ?? 0} className="mt-1">
          <ProgressTrack className="h-0.5 rounded-sm bg-neutral-800">
            <ProgressIndicator className="bg-green-500" />
          </ProgressTrack>
        </Progress>
      ) : null}
    </div>
  )
}
