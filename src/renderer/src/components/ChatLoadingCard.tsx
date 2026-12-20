import type { ReactElement } from 'react'
import { TextShimmer } from '@offgrid/operator-ui/operator/text-shimmer'
import { LoadingDots } from './ui/loading-dots'

interface ChatLoadingCardProps {
  readonly label: string
}

/** The one compact three-dot state used while a chat reply is still being prepared. */
export function ChatLoadingCard({ label }: ChatLoadingCardProps): ReactElement {
  if (label === 'Thinking...' || label === 'Thinking…') {
    return (
      <div role="status">
        <LoadingDots />
        <span className="sr-only">{label}</span>
      </div>
    )
  }
  return (
    <div className="flex items-center gap-2 rounded-md border border-neutral-800 bg-neutral-900/40 px-4 py-3">
      <LoadingDots />
      <span className="text-xs" role="status" aria-live="polite">
        <TextShimmer as="span">{label}</TextShimmer>
      </span>
    </div>
  )
}
