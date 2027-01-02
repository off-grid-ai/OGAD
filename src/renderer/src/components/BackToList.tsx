import { ArrowLeft } from '@phosphor-icons/react'
import { cn } from '@renderer/lib/utils'
import { Button } from '@renderer/components/ui/button'
import { IconTip } from './IconTip'

/** The way from the detail back to the list, where only one of them shows. */
export function BackToList({
  label,
  onBack,
  className
}: {
  label: string
  onBack: () => void
  className?: string
}): React.JSX.Element {
  return (
    <IconTip label={label}>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        aria-label={label}
        onClick={onBack}
        className={cn('m-1 shrink-0 self-start md:hidden', className)}
      >
        <ArrowLeft />
      </Button>
    </IconTip>
  )
}
