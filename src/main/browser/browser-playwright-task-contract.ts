import type { TaskExecutionPlan } from '../../shared/task-execution-plan'
import type { VisionScreen } from '../vision/vision-agent'
import type { VisionGuard } from '../vision/vision-guard'
import type { BrowserDriver } from './browser-driver'
import type { SemanticPageSession } from './playwright-mcp-session'

export interface BrowserPlaywrightTaskResult {
  ok: boolean
  fallback: boolean
  summary: string
  handoffs: number
}

export interface BrowserSemanticObservation {
  step: number
  phase: 'observing' | 'checking' | 'waiting' | 'complete'
  summary: string
  screenshot?: Awaited<ReturnType<VisionScreen['capture']>>
}

export interface BrowserPlaywrightTaskInput {
  goal: string
  plan: TaskExecutionPlan
  session: SemanticPageSession
  guard: VisionGuard
  /** The page's pointer overlay, where the session has one. Null: no pointer to show. */
  activeDriver: () => BrowserDriver | null
  activeUrl: () => string
  waitForUser: (why: string, signal?: AbortSignal) => Promise<void>
  takeGuidance: () => readonly string[]
  onStep: (note: string) => void
  onPhase: (phaseId: string) => void
  onProgress: (step: number, phase: 'observing' | 'thinking' | 'acting', action: string) => void
  /** Capture a model frame within the same lease as the semantic snapshot. */
  captureObservationImage?: () => Promise<Awaited<ReturnType<VisionScreen['capture']>> | undefined>
  onObservation?: (observation: BrowserSemanticObservation) => Promise<void>
  /** Fill the Vault login when the page shows a sign-in form. A step note, never a secret. */
  autofill?: () => Promise<string | null>
  /** A sandbox test profile: send, pay and delete go ahead without asking (browser-commit-gate.ts). */
  sandboxProfile?: boolean
  /** Web Use permission mode 'bypass': no approvals asked (sends, purchases, a page's instructions). */
  bypassPermissions?: boolean
  signal?: AbortSignal
}
