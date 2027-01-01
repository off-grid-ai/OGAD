import { IconChartBar, IconExternalLink } from '@tabler/icons-react'
import { CONSUMER_INDEX } from '@offgrid/models'
import { openExternal } from '../constants/links'

/** The Consumer AI Index, one click away on top of the chat models. It opens in the person's browser. */
export function ConsumerIndex({ className }: { className?: string }): React.JSX.Element {
  return (
    <button
      type="button"
      data-testid="consumer-index"
      onClick={() => openExternal(CONSUMER_INDEX.url)}
      className={`flex w-full items-center gap-3 rounded-xl border border-border/60 bg-card/50 px-4 py-3 text-left transition-colors hover:bg-card focus-visible:outline-2 focus-visible:outline-primary ${className ?? ''}`}
    >
      <IconChartBar className="h-4 w-4 shrink-0 text-primary" aria-hidden />
      <span className="min-w-0 flex-1 text-sm text-foreground">
        {CONSUMER_INDEX.title}{' '}
        <span className="ml-1 text-muted-foreground">{CONSUMER_INDEX.line}</span>
      </span>
      <IconExternalLink className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  )
}
