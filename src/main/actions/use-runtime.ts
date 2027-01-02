/**
 * The actions runtime - the app's one composition of the @offgrid/use engine
 * (R1 box 13). Electron-bound wiring only; every part it assembles is a
 * tested, injectable module: the app DB via makeUseDriver, the semantic rail
 * over runNativeAction, the gate host on the approval seam, and the park-
 * aware worker.
 *
 * Lease policy: ticks hold their queue lease while an action waits at the
 * gate, so visibility is set LONG (a day) and provably-stale leases from a
 * previous process are cleared at startup instead (releaseAll - safe because
 * the app is single-instance, so there is never a second live worker).
 */
import {
  HandlerRegistry,
  UseEngine,
  type ActionSource,
  type ProposeOutcome,
  type Rail,
  type TickOutcome,
  type ActionRecord,
  parseActionProposal
} from '@offgrid/use'
import { getDB } from '../database'
import { hasHook, HOOKS } from '../bootstrap/hookRegistry'
import { shell } from 'electron'
import { makeUseDriver } from './use-driver'
import { makeSemanticRailExecutor } from './semantic-rail'
import { makeOutlookNativeReader, makeWindowsSemanticRailExecutor } from './semantic-rail-win'
import { runPowerShell } from './win-powershell'
import { makeReadBackVerifiers } from './verification'
import { runNativeAction } from './native-helper'
import { gateHost, onActionParked, onGateParked, whenActionParked } from './gate-host'
import { createActionWorker, type ActionWorker } from './use-worker'
import { makeBrowserRailExecutor, registerBrowserRail } from '../browser/browser-rail'
import { getWebUseRailHost } from '../browser/web-use-host'
import { makeVisionRailExecutor, registerVisionRail } from '../vision/vision-rail'
import { getVisionRailHost } from '../vision/vision-host'
import {
  makeComputerTaskExecutor,
  parseForcedRail,
  type ComputerTaskTiers
} from '../accessibility/ax-rail'
import { getAxRailHost } from '../accessibility/ax-host'
import { callConnectorTool, getConnectorMeta } from '../mcp'
import { makeConnectorRailExecutor } from './connector-rail'
import { withRemoteScreenGate } from './remote-screen-gate'
import { currentRemoteScreenTaskSession } from './remote-screen-session'
import { getTaskExecutionDevice, getTaskRun, recordTaskRun } from '../tasks/task-history'
import { taskLaunchFromActionArgs } from '../tasks/task-launch-identity'
import { taskKindForActionType } from '../tools/nativeActionToolExtension-logic'
import { withTaskModelMemory } from '../model-memory'
import { getComputerUseSettings } from '../computer-use-settings'
import { isAutomationTaskTerminal } from '@offgrid/automation'
import { executeWorkspaceAction, registerWorkspaceRail } from '../workspace/rail'

export interface ActionsRuntime {
  propose(
    input: unknown,
    meta: { source: ActionSource; sourceRef?: string }
  ): Promise<ProposeOutcome>
  /** Reverse a done action through its handler's undo capability. */
  undo(record: ActionRecord): Promise<{ ok: boolean; detail?: string }>
  /** Every outcome as it lands, with whether it can be undone - the chat
   *  card and Undo chip feed. Returns unsubscribe. */
  onOutcome(listener: (event: { outcome: TickOutcome; undoable: boolean }) => void): () => void
  waitForOutcome(actionId: string, timeoutMs: number): Promise<TickOutcome | undefined>
  whenParked(actionId: string): Promise<void>
  onParked(actionId: string, listener: () => void): () => void
  kick(): void
  /** True when a pro approval queue is listening - the chat tool keeps the
   *  legacy path then, so an unmigrated pro build behaves exactly as today. */
  approvalHookActive(): boolean
}

export function buildRegistry(run: typeof runNativeAction): HandlerRegistry {
  const registry = new HandlerRegistry()
  const verifiers = makeReadBackVerifiers(run)
  /** Undo = delete the exact effect the create returned (Approval UX v2):
   *  the capability that makes these reversible, which is what lets them
   *  auto-run with a verified confirmation + Undo instead of a pre-gate. */
  const undoVia =
    (command: 'calendar.deleteEvent' | 'reminders.delete') =>
    async (action: ActionRecord): Promise<{ ok: boolean; detail?: string }> => {
      const res = await run({ command, args: { id: action.effectId } })
      return res.ok ? { ok: true } : { ok: false, detail: res.error }
    }
  // Calendar and reminders are observable: read back after create, so a
  // failed write retries once and "done" means the item is really there.
  registry.register({
    type: 'calendar',
    rail: 'semantic',
    defaultRisk: 'mutate',
    verification: 'read_back',
    verify: verifiers.calendar,
    undo: undoVia('calendar.deleteEvent')
  })
  registry.register({
    type: 'reminder',
    rail: 'semantic',
    defaultRisk: 'mutate',
    verification: 'read_back',
    verify: verifiers.reminder,
    undo: undoVia('reminders.delete')
  })
  // Sends have no reliable read-back ("did it send?"), so they are fuzzy
  // and single-attempt behind the gate - a wrong verify can never double-
  // send. open_url's launch result IS its verdict; lookups are reads.
  for (const handler of [
    { type: 'message', defaultRisk: 'mutate' },
    { type: 'email', defaultRisk: 'mutate' },
    { type: 'open', defaultRisk: 'navigate' },
    { type: 'lookup', defaultRisk: 'read' }
  ] as const) {
    registry.register({
      type: handler.type,
      rail: 'semantic',
      defaultRisk: handler.defaultRisk,
      verification: 'none_fuzzy'
    })
  }
  // The browser rail: web_use, on every platform (Electron CDP is the same
  // everywhere). Declared in the browser module so its rail/risk live there.
  registerBrowserRail(registry)
  // The vision rail: computer_use, the supervised tier. Registered so the
  // engine routes it; the host refuses cleanly until actuation is available,
  // and the tool is not offered to the model until then.
  registerVisionRail(registry)
  registry.register({
    type: 'connector',
    rail: 'connector',
    defaultRisk: 'mutate',
    verification: 'none_fuzzy'
  })
  // The workspace rail: file changes and commands the assistant runs in granted folders.
  registerWorkspaceRail(registry)
  return registry
}

/** Select only an implementation that exists on the target platform. */
export function pickByPlatform<T>(platform: NodeJS.Platform, win: T, mac: T, unsupported: T): T {
  if (platform === 'win32') return win
  if (platform === 'darwin') return mac
  return unsupported
}

function recordAuthenticatedTaskLaunch(
  action: ActionRecord,
  kind: 'web_use' | 'computer_use'
): void {
  const launch = taskLaunchFromActionArgs(action.args)
  if (!launch) return
  const executionDevice = getTaskExecutionDevice()
  const args = action.args as Record<string, unknown>
  const title = typeof args.goal === 'string' && args.goal.trim() ? args.goal : action.intent
  recordTaskRun({
    taskId: action.id,
    journeyId: action.sourceRef ?? action.id,
    launchId: launch.launchId,
    requestingDeviceId: launch.requestingDeviceId,
    kind,
    title,
    executionDeviceId: executionDevice.id,
    executionDeviceName: executionDevice.name
  })
}

/** Materialize an accepted long-running task before Chat reports that it started. */
function recordAcceptedTaskLaunch(
  input: unknown,
  sourceRef: string | undefined,
  outcome: ProposeOutcome
): void {
  if (!outcome.accepted || outcome.deduped) return
  const parsed = parseActionProposal(input)
  if (!parsed.ok) return
  const kind = taskKindForActionType(parsed.value.type)
  if (!kind) return
  const args = parsed.value.args as Record<string, unknown>
  const launch = taskLaunchFromActionArgs(args)
  const executionDevice = getTaskExecutionDevice()
  const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
  recordTaskRun({
    taskId: outcome.id,
    journeyId: sourceRef ?? outcome.id,
    kind,
    title: goal || parsed.value.intent,
    status: 'running',
    phase: 'preparing',
    currentAction: 'Starting task',
    executionDeviceId: executionDevice.id,
    executionDeviceName: executionDevice.name,
    ...(launch ? { launchId: launch.launchId, requestingDeviceId: launch.requestingDeviceId } : {})
  })
}

/** Keep the durable task projection aligned with the action engine's terminal decision. */
function recordTaskActionOutcome(outcome: TickOutcome): void {
  // The task host already records Stop, failure, or verified completion. A later action
  // engine outcome must not turn that finished run back into a waiting session.
  const task = getTaskRun(outcome.id)
  if (task && isAutomationTaskTerminal(task.status)) return
  if (outcome.outcome === 'poisoned') {
    if (task) {
      recordTaskRun({
        taskId: task.taskId,
        kind: task.kind,
        title: task.title,
        status: 'failed',
        summary: outcome.error
      })
    }
    return
  }
  const kind = taskKindForActionType(outcome.record.type)
  if (!kind || outcome.outcome === 'done') return
  const detail = outcome.record.attemptLog.at(-1)?.detail?.trim()
  // The engine's decision is final: nothing is still running to wait on. A run that needs the
  // person (a model to download, a change to make) ends stopped, so its task offers Continue;
  // "waiting" here left a task with no live session and no control at all.
  const status = outcome.outcome === 'rejected' ? 'failed' : 'stopped'
  const summary =
    detail ||
    (outcome.outcome === 'rejected'
      ? 'The task was declined and did not run.'
      : outcome.outcome === 'edited'
        ? 'The task is waiting for changes.'
        : 'The task ran but could not be confirmed.')
  recordTaskRun({
    taskId: outcome.id,
    kind,
    title: outcome.record.intent,
    status,
    summary
  })
}

let runtime: ActionsRuntime | null = null

/** Lazy singleton: built on first use so the DB and helper exist by then. */
export function getActionsRuntime(): ActionsRuntime {
  if (runtime) {
    return runtime
  }

  // The platform decides which semantic rail implements the port - the one
  // concrete choice, made once here; nothing above it branches on an OS.
  const registry = buildRegistry(
    pickByPlatform(
      process.platform,
      makeOutlookNativeReader(runPowerShell),
      runNativeAction,
      async () => ({ ok: false, error: 'native actions are not available on this platform' })
    )
  )
  const semanticExecute = pickByPlatform(
    process.platform,
    makeWindowsSemanticRailExecutor({
      runPs: runPowerShell,
      openUrl: async (url: string) => {
        await shell.openExternal(url)
        return { ok: true as const, result: {} }
      }
    }),
    makeSemanticRailExecutor(runNativeAction),
    async () => ({ ok: false, detail: 'native actions are not available on this platform' })
  )
  // The browser rail's live host (WebContentsView + CDP + model + watched
  // pane) is created lazily on first web_use so a session that never runs one
  // pays nothing for it.
  const rawBrowserExecute = makeBrowserRailExecutor({
    // In-app, or the user's default browser through the paired extension (web-use-host.ts).
    runTask: (request) => getWebUseRailHost().runTask(request)
  })
  // BrowserHost owns the Web Use model lifecycle. It resolves the adapter and
  // records the model identity only after the specialist swap completes. A
  // second wrapper here caused nested swaps and restored Chat too early.
  const browserExecute = withRemoteScreenGate('web_use', (action) =>
    withTaskModelMemory(() => rawBrowserExecute(action))
  )
  const connectorExecute = makeConnectorRailExecutor(callConnectorTool)
  // The vision rail's live host (screen capture + actuation + grounding model),
  // created lazily on first computer_use.
  const visionExecute = makeVisionRailExecutor({
    runTask: (goal, taskId, journeyId, checkpoint, continuation, targetLabel, sessionLimitMs) =>
      getVisionRailHost().runTask(
        goal,
        taskId,
        journeyId,
        checkpoint,
        continuation,
        targetLabel,
        sessionLimitMs
      )
  })
  // VisionHost owns the selected model strategy for the whole task. The outer
  // Computer Use gate binds the selected local or remote model to every rail.
  const groundedVisionExecute: ComputerTaskTiers['visionExecute'] = (
    action,
    checkpoint,
    continuation,
    targetLabel
  ) => visionExecute(action, checkpoint, continuation, targetLabel)
  // Direct modes tier AX before vision. The composed strategies keep one vision
  // graph in charge and feed it aligned AX/UIA controls. The environment override
  // still forces one rail for diagnostics.
  const computerTaskTiers: ComputerTaskTiers = {
    routingSnapshot: (goal, visionEnabled) => getAxRailHost().routingSnapshot(goal, visionEnabled),
    runAx: (goal, taskId, journeyId, app, request) =>
      getAxRailHost().runTask(goal, taskId, app, request.initial, {
        journeyId,
        sessionLimitMs: request.sessionLimitMs,
        recoverWithVision: request.recoverWithVision
      }),
    visionExecute: groundedVisionExecute
  }
  const computerTaskExecute = withRemoteScreenGate('computer_use', (action) => {
    const settings = getComputerUseSettings()
    const strategy = currentRemoteScreenTaskSession()?.modelStrategy ?? settings.modelStrategy
    return makeComputerTaskExecutor(computerTaskTiers, {
      // The composed strategies use one verified graph for native selection,
      // reasoning recovery, visual grounding, actuation, and verification.
      forcedRail: parseForcedRail(process.env.OFFGRID_COMPUTER_RAIL),
      enabledRails:
        strategy === 'decision_plus_specialist' || strategy === 'decision_plus_reasoning'
          ? ['ax', ...settings.enabledRails.filter((rail) => rail !== 'ax')]
          : settings.enabledRails,
      preferVisionGraph: strategy === 'text_plus_specialist'
    })(action)
  })
  const engine = new UseEngine({
    driver: makeUseDriver(getDB()),
    // Read-back verification reads the world back through the platform's own
    // surface: the Swift helper's list verbs on macOS, Outlook COM on
    // Windows - the same command names, so buildRegistry is unchanged.
    registry,
    device: {
      async execute(action: ActionRecord, rail: Rail) {
        if (rail === 'semantic') {
          return semanticExecute(action)
        }
        if (rail === 'browser') {
          recordAuthenticatedTaskLaunch(action, 'web_use')
          return browserExecute(action)
        }
        if (rail === 'connector') {
          return connectorExecute(action)
        }
        if (rail === 'workspace') {
          return executeWorkspaceAction(action)
        }
        if (rail === 'vision') {
          recordAuthenticatedTaskLaunch(action, 'computer_use')
          // computer_use: accessibility-first, vision as the fallback tier.
          return withTaskModelMemory(() => computerTaskExecute(action))
        }
        return { ok: false, detail: `the '${rail}' rail is not built yet` }
      }
    },
    gate: (request) =>
      gateHost(request, { connectorName: (connectorId) => getConnectorMeta(connectorId)?.name }),
    attemptTimeoutMs: 30_000, // the helper's own timeout is 20s
    visibilityMs: 24 * 60 * 60 * 1000
  })

  const worker: ActionWorker = createActionWorker(engine, { onParked: onGateParked })
  // Long-running task tools return after launch, so no Chat waiter remains to project a later
  // terminal engine outcome. Keep the durable task row correct for every worker completion.
  worker.onOutcome(recordTaskActionOutcome)

  const ready = (async () => {
    await engine.init()
    await engine.queue.releaseAll() // stale leases from the previous process
    worker.kick() // resume anything the last session left behind
  })()

  // Scheduled actions become due while the app idles; a slow heartbeat
  // re-kicks the drain. unref'd so it never holds the process open.
  const heartbeat = setInterval(() => worker.kick(), 30_000)
  heartbeat.unref()

  runtime = {
    async propose(input, meta) {
      await ready
      const outcome = await engine.propose(input, meta)
      recordAcceptedTaskLaunch(input, meta.sourceRef, outcome)
      worker.kick()
      return outcome
    },
    async waitForOutcome(actionId, timeoutMs) {
      await ready
      return worker.waitForOutcome(actionId, timeoutMs)
    },
    whenParked: whenActionParked,
    onParked: onActionParked,
    kick: () => worker.kick(),
    undo: async (record) => {
      await ready
      return engine.undo(record)
    },
    onOutcome: (listener) =>
      worker.onOutcome((outcome) => {
        const undoable =
          outcome.outcome === 'done' &&
          !!outcome.record.effectId &&
          !!registry.get(outcome.record.type)?.undo
        listener({ outcome, undoable })
      }),
    approvalHookActive: () =>
      hasHook(HOOKS.actionsProposeApproval) || hasHook(HOOKS.legacyMcpProposeApproval)
  }
  return runtime
}
