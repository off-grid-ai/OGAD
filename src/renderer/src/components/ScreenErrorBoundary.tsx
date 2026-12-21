import { Component, type ErrorInfo, type ReactNode } from 'react'
import { reportRendererError } from '@renderer/lib/analytics'

/**
 * Keeps one screen's crash on that screen. Without it a render error unmounts the whole app and
 * the window goes black. Here the screen says what happened and offers Try again; the sidebar and
 * every other screen keep working, and the error is reported (with Crash reports on).
 */
export class ScreenErrorBoundary extends Component<
  { children?: ReactNode; /** Moving to another screen clears the error. */ resetKey?: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    reportRendererError(
      Object.assign(new Error(error.message), {
        name: error.name,
        stack: `${error.stack ?? ''}\n${info.componentStack ?? ''}`
      })
    )
  }

  componentDidUpdate(prev: { resetKey?: string }): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div role="alert" className="flex flex-col items-start gap-3 py-8">
        <p className="text-sm text-neutral-200">This screen hit a problem.</p>
        <p className="max-w-[68ch] font-mono text-xs text-neutral-500">{error.message}</p>
        <button
          type="button"
          onClick={() => this.setState({ error: null })}
          className="rounded-md bg-green-500 px-3 py-1.5 text-xs text-neutral-950 hover:bg-green-400"
        >
          Try again
        </button>
      </div>
    )
  }
}
