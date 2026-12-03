import { track } from '../analytics'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import type { WebContentsView } from 'electron'
import type { BrowserDriver } from './browser-driver'
import {
  AgentInterrupted,
  runAgentLoop,
  type AgentAction,
  type AgentActionOutcome,
  type AgentLoopPorts,
  type AgentObservation,
  type AgentTarget,
  type AgentValue
} from '@offgrid/use'
import type { WebUseAgentModels } from '../../shared/web-use-settings'
import type { SemanticDecision } from './browser-playwright-policy'
import type { PlaywrightToolResult } from './playwright-mcp-session'
import {
  clickWithFallback,
  isPrivateSemanticTarget,
  safeWebUrl
} from './browser-playwright-actions'
import { observeUntilLoaded } from './browser-playwright-task'
import type {
  BrowserPlaywrightTaskInput,
  BrowserPlaywrightTaskResult,
  BrowserSemanticObservation
} from './browser-playwright-task-contract'
import {
  combinedSignal,
  compact,
  hasSemanticReferences,
  isUncertainActionTimeout,
  observeWithCurrentLease
} from './browser-playwright-task-support'
import { callBrowserAgentModel, type BrowserAgentRole } from './browser-agent-models'
import { benchTrace, noteBenchAsk } from './web-use-bench-trace'
import { noteDebug, pauseRound, planText, stepDebug } from './web-use-step-debug'
import { scoreWebLines, webRankerInstalled } from './web-ranker'
import { vaultSiteLinks, vaultSites } from './browser-vault-fill'

/**
 * The goal with the user's sites as known facts (`Known: your accounts: ...`, the form nested goals
 * already use). A task names what to do, not where: "book the flight Sam asked for" needs the
 * airline the user has an account with (25 Nov: the planner never left the mail app without it).
 */
/** Refs for the sites bar: far above any page's own (Playwright numbers from e1). */
const SITE_REF_BASE = 99_001

function sitesBarLines(sites: { title: string; url: string }[]): string {
  if (!sites.length) return ''
  const links = sites.map(
    ({ title, url }, i) => `  - link "${title.replace(/"/g, "'")}" [ref=e${SITE_REF_BASE + i}]:\n    - /url: ${url}`
  )
  return ['- navigation "Your sites":', ...links].join('\n')
}

/** The bar as the first lines of the page's snapshot (after the yaml fence when there is one). */
function withSitesBar(snapshot: string, bar: string): string {
  if (!bar) return snapshot
  const fence = snapshot.indexOf('```yaml\n')
  if (fence < 0) return `${bar}\n${snapshot}`
  const at = fence + '```yaml\n'.length
  return `${snapshot.slice(0, at)}${bar}\n${snapshot.slice(at)}`
}

/** The address of a sites-bar link, for a click on its ref; null for the page's own refs. */
function siteBarUrl(snapshot: string, ref: string | undefined): string | null {
  const n = Number(/^e(\d+)$/.exec(ref ?? '')?.[1])
  if (!(n >= SITE_REF_BASE)) return null
  const lines = snapshot.split('\n')
  const at = lines.findIndex((line) => line.includes(`[ref=${ref}]`))
  return at < 0 ? null : (/\/url: (https:\/\/\S+)/.exec(lines[at + 1] ?? '')?.[1] ?? null)
}

/** What the planner is told it knows: today's date and the user's accounts. */
async function knownFacts(): Promise<string[]> {
  const sites = await vaultSites().catch(() => [])
  // The models do not know today: "11 December" became 11/12/2025 (25 Nov 2026).
  const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  return [`today is ${today}`, ...(sites.length ? [`your accounts: ${sites.join('; ')}`] : [])]
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** A typed date as yyyy-mm-dd, or null: ISO, "11 December 2026", "December 11, 2026", 11/12/2026
 *  (day first unless that cannot be). */
/** The day-and-month dates a text names ("Friday 11 December", "Dec 11"), as [month, day]. */
function namedDates(text: string): [number, number][] {
  const t = text.toLowerCase()
  const out: [number, number][] = []
  for (const m of t.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/g))
    out.push([MONTHS.indexOf(m[2]!) + 1, +m[1]!])
  for (const m of t.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/g))
    out.push([MONTHS.indexOf(m[1]!) + 1, +m[2]!])
  return out
}

/** A yyyy-mm-dd date in words: "Fri 11 Dec 2026", which a model can match to "11 December". */
export function dateWords(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  const day = new Date(Date.UTC(y!, m! - 1, d!)).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' })
  return `${day} ${d} ${MONTHS[m! - 1]!.replace(/^./, (c) => c.toUpperCase())} ${y}`
}

/**
 * A typed date as yyyy-mm-dd. context: the task and its source. "a/b/yyyy" with both parts 12 or less
 * reads as the date the context names (25 Nov: "12/11/2026" meant 11 December and was stored as
 * 12 November); day-first only when the context names neither.
 */
export function isoDate(text: string, context = ''): string | null {
  const t = text.trim().toLowerCase()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const ok = (y: number, m: number, d: number): string | null =>
    y > 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${pad(m)}-${pad(d)}` : null
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t)
  if (m) return ok(+m[1]!, +m[2]!, +m[3]!)
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t)
  if (m) {
    const [a, b, y] = [+m[1]!, +m[2]!, +m[3]!]
    if (a > 12) return ok(y, b, a)
    if (b > 12) return ok(y, a, b)
    const named = namedDates(context)
    const monthFirst = named.some(([mm, dd]) => mm === a && dd === b) && !named.some(([mm, dd]) => mm === b && dd === a)
    return monthFirst ? ok(y, a, b) : ok(y, b, a)
  }
  m = /^(?:\w+,?\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(\d{4})$/.exec(t)
  if (m) return ok(+m[3]!, MONTHS.indexOf(m[2]!.slice(0, 3)) + 1, +m[1]!)
  m = /^(?:\w+,?\s+)?([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(t)
  if (m) return ok(+m[3]!, MONTHS.indexOf(m[1]!.slice(0, 3)) + 1, +m[2]!)
  return null
}

/** Set a date field (input type=date) to yyyy-mm-dd the way a picker does; typed text does not
 *  land in one. Null when the target is not a date field. */
const SET_DATE = (iso: string): string => `(el) => {
  if (!el || !/^(date|datetime-local|month)$/.test(el.type)) return 'not a date field'
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(el, el.type === 'month' ? ${JSON.stringify(iso)}.slice(0, 7) : ${JSON.stringify(iso)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return 'set ' + el.value
}`
import { encodeTaskExecutionPlan, encodeTaskPhase } from '../../shared/task-execution-plan'
import { commitClick, commitKeyPress } from './browser-commit-gate'

/**
 * The browser around the page (browser-host.ts): the Vault, the task's own trail, tabs and the
 * uploads folder. Optional, so the extension and Firefox hosts run without it.
 */
export interface AgentBrowserPort {
  /** Fill the Vault login when the page shows a sign-in form. A step note, never a secret. */
  autofill(): Promise<string | null>
  /** How many times this task has opened the address. */
  visits(url: string): number
  /** Show the tab Playwright just selected. */
  showTab(index: number): void
  /** A file from the task's uploads folder, or null when there is none by that name. */
  uploadPath(name: string): string | null
}

export interface BrowserAgentTaskInput extends BrowserPlaywrightTaskInput {
  /** The page as the models see it: a JPEG at the CSS viewport size (training: quality 70). */
  screenshot: () => Promise<Buffer>
  models: WebUseAgentModels
  browser?: AgentBrowserPort
}

/** The snapshot line of one ref: `- textbox "Email" [ref=e15]`. Same pattern as capture.mjs. */
const REF_LINE = /^(\s*)- (.*?)\s*\[ref=((?:f\d+)?e\d+)\]/
/** wait_idle: reads of the page until two in a row match, at most this long. */
const IDLE_MS = 5_000
const IDLE_READ_MS = 350
const MAX_WAIT_MS = 30_000

/**
 * Web Use with the planner_actor_evaluator strategy (docs/MODEL_CONTRACT.md). The loop itself is
 * @offgrid/use runAgentLoop; this file gives it the in-app browser: Playwright MCP snapshots and
 * actions, page screenshots, the three model endpoints, and the shared input lease the user
 * takes over with.
 */
export async function runBrowserAgentTask(
  input: BrowserAgentTaskInput
): Promise<BrowserPlaywrightTaskResult> {
  // A count only: never the task, the page, its URL or its domain.
  track('feature_used', { feature: 'browser_action' })
  try {
    return await runAgentTask(input)
  } catch (error) {
    if (input.signal?.aborted) throw input.signal.reason ?? error
    const detail = error instanceof Error ? error.message : String(error)
    console.warn('[web-use][agent] loop failed', { error: compact(detail) })
    return {
      ok: false,
      fallback: false,
      summary: `Web Use stopped: ${compact(detail)}`,
      handoffs: 0
    }
  }
}

async function runAgentTask(input: BrowserAgentTaskInput): Promise<BrowserPlaywrightTaskResult> {
  const first = await observeUntilLoaded(input)
  if (first.isError || !hasSemanticReferences(first.text)) {
    return {
      ok: false,
      fallback: false,
      summary: first.isError
        ? `The page could not be read: ${compact(first.text)}`
        : 'The page did not expose usable semantic controls.',
      handoffs: 0
    }
  }
  let pending: PlaywrightToolResult | null = first
  let step = 0
  let seenEpoch = input.guard.currentActionLease().epoch

  const consentSeen = new Set<string>()
  // The user's sites as a bookmarks bar on every page the agent reads (Mac, 25 Nov): the planner
  // never left the mail app with the sites only named in the goal; a link is what the models act on.
  let sitesBar = ''
  const observe = async (): Promise<AgentObservation<Buffer>> => {
    let read = pending ?? (await observeWithCurrentLease(input))
    pending = null
    if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] observed')
    if (read.isError) throw new Error(`The page could not be read: ${compact(read.text)}`)
    if (await dismissConsent(input, read.text, consentSeen)) {
      const after = await observeWithCurrentLease(input)
      if (!after.isError) read = after
    }
    // The Vault signs in for the agent: the model sees the filled username, never the password.
    const filled = await input.browser?.autofill().catch(() => null)
    if (filled) {
      input.onStep(filled)
      const after = await observeWithCurrentLease(input)
      if (!after.isError) read = after
    }
    const image = await input.screenshot()
    if (stepDebug.on) stepDebug.image = image
    if (benchTrace.current) benchTrace.current.finalPage = read.text
    await publish(input, { step, phase: 'checking', summary: `Step ${step}` })
    // Read until the Vault answers: it can still be unlocking when the task starts.
    if (!sitesBar) {
      const sites = await vaultSiteLinks().catch(() => [])
      // OFFGRID_WEBUSE_NO_SITES_BAR=1: the bench runs without the bar, as the shipping app does (Mac 27 Nov).
      sitesBar = process.env.OFFGRID_WEBUSE_NO_SITES_BAR ? '' : sitesBarLines(sites)
    }
    const url = pageUrl(read.text)
    return {
      snapshot: withSitesBar(read.text, sitesBar),
      image,
      url,
      scrollY: await scrollPosition(input)
    }
  }

  const model = async (
    role: BrowserAgentRole,
    request: string,
    image: Buffer | null,
    temperature = 0
  ): Promise<string> => {
    input.onProgress(step, 'thinking', `Asking the ${role}`)
    const lease = input.guard.currentActionLease()
    const endpoint =
      role === 'answerer' ? (input.models.answerer ?? input.models.planner) : input.models[role]
    const startedAt = Date.now()
    // The full screenshot, as in training: no crop.
    const shown = image
    if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] model start', role, shown ? shown.length : 0)
    const reply = await callBrowserAgentModel(
      role,
      endpoint,
      request,
      shown,
      combinedSignal(input.signal, lease.signal),
      temperature
    ).catch((error: unknown) => {
      // The user took control mid-call: the loop checks the take over next.
      if (lease.signal.aborted && !input.signal?.aborted) throw new AgentInterrupted()
      throw error
    })
    noteDebug(`${role}: ${reply.trim().slice(0, 600)}`)
    // The log holds metadata only: never the model's reply, which can quote the page.
    console.log('[web-use][agent] model reply', {
      role,
      chars: String(reply).length,
      // Bench runs only (sandbox test accounts): the raw text, so an unreadable action can be diagnosed.
      ...(process.env.OFFGRID_WEBUSE_BENCH ? { text: String(reply).slice(0, 400) } : {})
    })
    benchTrace.current?.timings[role].push(Date.now() - startedAt)
    return reply
  }

  const userSaid = (): string => input.takeGuidance().join('; ')

  // The task's stages are the planner's plan: shown when made or re-made, and the current stage
  // moves with the evaluator. The task screen shows up to 16 stages, the plan format's limit (25 Nov: the cut at 7 hid the email step).
  let shownPlan = ''
  let shownPhase = 0
  let planSize = 0
  // Milestones an earlier phase of the task finished (reading Sam's email): they stay on the list,
  // done, above the doing plan. The doing plan replaced them and the finished milestone vanished
  // (Mac 26 Nov: "it ate up the first milestone it completed").
  let carried: string[] = []
  let ownTitles: string[] = []
  const showPlan = (plan: readonly { title: string }[], current: number): void => {
    ownTitles = plan.map((step) => step.title)
    const phases = [...carried, ...ownTitles]
      .slice(0, 16)
      .map((title, index) => ({ id: `phase-${index + 1}`, title }))
    planSize = phases.length
    const encoded = encodeTaskExecutionPlan({ version: 1, phases })
    if (encoded !== shownPlan) {
      shownPlan = encoded
      shownPhase = 0
      input.onStep(encoded)
    }
    const phase = Math.min(Math.max(carried.length + current, 1), phases.length)
    if (phase > shownPhase) {
      shownPhase = phase
      input.onStep(encodeTaskPhase(`phase-${phase}`))
    }
  }

  // The ranked page view for the models set to read it, when the ranker is installed.
  const viewRoles = (['actor', 'evaluator'] as const).filter(
    (role) => input.models[role].rankedView
  )
  if (viewRoles.length && !webRankerInstalled()) {
    console.warn(
      '[web-use][agent] ranked page view set, but the web page ranker is not installed; using the 18k cut'
    )
  }
  const pageView =
    viewRoles.length && webRankerInstalled()
      ? {
          roles: viewRoles,
          score: async (query: string, units: readonly string[]) => {
            const startedAt = Date.now()
            if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] rank start', units.length)
            const ranked = await scoreWebLines(query, units)
            // The sites bar always stays in view, like a browser's bookmarks bar: the ranker
            // scores "Sandbox airline" low for "Search for flights" and cut the way out (25 Nov).
            const top = Math.max(0, ...ranked) + 1
            const scores = ranked.map((score, i) =>
              /Your sites|\[ref=e99\d{3}\]/.test(units[i] ?? '') ? top : score
            )
            console.log('[web-use][agent] ranked page view', {
              lines: units.length,
              ms: Date.now() - startedAt
            })
            return scores
          }
        }
      : undefined
  let debugNote = ''
  const ports: AgentLoopPorts<Buffer> = {
      observe,
      ...(pageView ? { pageView } : {}),
      // The same ranker picks PAST and the run's memory for the models that read the ranked view.
      ...(pageView ? { historyView: { roles: pageView.roles, score: pageView.score } } : {}),
      confirmEarlySuccess: true,
      // A sampled re-plan: the loop asks for one when the same plan keeps coming back.
      // A fresh plan keeps its "Open <site>" step: from a blank tab that is the right first move, and
      // the harness clicks the site in the sites bar itself (25 Nov: "Open Sandbox airline" dropped,
      // the actor made up a Google search instead). A re-plan still loses them.
      planner: (request, options) => model('planner', request, null, options?.sample ? 0.7 : 0),
      actor: (request, image) => model('actor', request, image),
      evaluator: (request, image) => model('evaluator', request, image),
      // Without an answer model the evaluator's success text is the answer.
      ...(input.models.answerer
        ? { answerer: (request: string) => model('answerer', request, null) }
        : {}),
      execute: async (action, snapshot) => {
        if (stepDebug.on) {
          const at = action.args[0] ? resolveValue(action.args[0], snapshot) : null
          const note = await pauseRound(action.line, at ? refLine(snapshot, at) : undefined, input.signal)
          if (note) {
            debugNote = note
            return { isError: true, text: `not run: the user stopped it: ${note}` }
          }
        }
        step += 1
        input.onProgress(step, 'acting', action.line)
        const armed = await armReaction(input)
        const outcome = await executeAgentAction(input, action, snapshot)
        if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] executed', action.line)
        const reaction = armed ? await readReaction(input) : null
        if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] reaction read')
        benchTrace.current?.steps.push({
          action: action.line,
          result: outcome.isError ? compact(outcome.text) : 'ok',
          reaction: reaction?.summary ?? null
        })
        input.onStep(
          `${action.line}: ${outcome.isError ? compact(outcome.text) : reaction?.summary || 'done'}`
        )
        return reaction
          ? { ...outcome, changed: reaction.changed, reaction: reaction.summary }
          : outcome
      },
      handOff: async (why) => {
        // A bench list run (OFFGRID_WEBUSE_BENCH) has nobody to hand to: the run ends as "asked" at once
        // instead of idling to the time limit (a third of a harvest's time went to these waits, 2 Dec).
        // The app's own runs wait for the person.
        if (process.env.OFFGRID_WEBUSE_BENCH && benchTrace.current) {
          noteBenchAsk(`takeover: ${why}`, '')
          throw new Error(`handed to the user: ${why}`)
        }
        input.onStep(`waiting for you: ${why}`)
        await input.waitForUser(why, input.signal)
        seenEpoch = input.guard.currentActionLease().epoch
        return userSaid()
      },
      userTookOver: async () => {
        if (debugNote) {
          const said = debugNote
          debugNote = ''
          return said
        }
        if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] took-over check', input.guard.automationStatus)
        await input.guard.waitUntilRunnable(input.signal)
        input.signal?.throwIfAborted()
        if (input.guard.isHalted) {
          throw new Error(input.guard.snapshot().reason || 'Task is no longer active')
        }
        const epoch = input.guard.currentActionLease().epoch
        if (epoch === seenEpoch) return null
        seenEpoch = epoch
        return userSaid()
      },
      onEvent: (event) => {
        if (event.type === 'plan' && event.depth) {
          // A sub-goal's plan: traced; the stages on screen stay the task's own plan.
          if (stepDebug.on) stepDebug.subPlan = `depth ${event.depth}:\n${planText(event.plan, event.current)}`
          console.log('[web-use][agent] sub-plan', {
            depth: event.depth,
            steps: event.plan.length,
            current: event.current
          })
          benchTrace.current?.steps.push({
            depth: event.depth,
            plan: event.plan.map((s) => s.title),
            current: event.current
          })
        } else if (event.type === 'plan') {
          if (stepDebug.on) {
            stepDebug.plan = planText(event.plan, event.current)
            stepDebug.subPlan = ''
          }
          console.log('[web-use][agent] plan', { steps: event.plan.length, current: event.current })
          if (benchTrace.current) benchTrace.current.plan = event.plan.map((s) => s.title)
          showPlan(event.plan, event.current)
        } else if (event.type === 'subgoal') {
          noteDebug(event.result ? `sub-goal ended (${event.result.outcome}): ${event.result.summary}` : `sub-goal started: ${event.goal}`)
          console.log('[web-use][agent] sub-goal', {
            depth: event.depth,
            outcome: event.result?.outcome ?? 'start'
          })
          benchTrace.current?.steps.push(
            event.result
              ? {
                  depth: event.depth,
                  subgoal: event.goal,
                  outcome: event.result.outcome,
                  summary: event.result.summary
                }
              : { depth: event.depth, subgoal: event.goal }
          )
          // The card shows the part itself, not the models' "(done when: …). Part of: <whole task>" form.
          if (!event.result) input.onStep(`Working on: ${(event.goal.split(/ \(done when:|\. Part of: | Part of: /)[0] ?? event.goal).trim()}`)
        } else if (event.type === 'verdict') {
          console.log('[web-use][agent] verdict', { kind: event.verdict.kind })
          benchTrace.current?.steps.push({ verdict: event.verdict })
        } else if (event.type === 'user') {
          input.onStep(event.entry)
        } else if (event.type === 'progress') {
          // Mac 26 Nov: the first plan takes a while; say what the run is doing so it never looks stuck.
          console.log('[web-use][agent] progress', { depth: event.depth ?? 0 })
          benchTrace.current?.steps.push({ progress: event.text, ...(event.depth ? { depth: event.depth } : {}) })
          input.onStep(event.text)
        } else if (event.type === 'guard') {
          noteDebug(`harness: ${event.text}`)
          console.log('[web-use][agent] guard', { chars: event.text.length })
          benchTrace.current?.steps.push({ guard: event.text })
          input.onStep(event.text)
        }
      }
    }
  const nested = input.models.nestedPlanning ? { nested: {} } : {}
  const result = await runAgentLoop<Buffer>({ goal: input.goal, known: await knownFacts(), ...nested }, ports)
  // A finished task: every stage is done.
  if (result.outcome === 'success' && planSize > shownPhase)
    input.onStep(encodeTaskPhase(`phase-${planSize}`))
  if (benchTrace.current) {
    benchTrace.current.end =
      result.outcome === 'success' ? 'success' : result.outcome === 'fail' ? 'fail' : 'gave_up'
    benchTrace.current.detail =
      result.outcome === 'success' ? `success(${JSON.stringify(result.summary)})` : result.summary
  }
  if (result.outcome !== 'success') {
    if (result.outcome === 'fail') input.guard.fail(result.summary)
    return { ok: false, fallback: false, summary: result.summary, handoffs: result.handoffs }
  }
  // The evaluator saw the evidence; the shared owner still needs its verification observation.
  if (input.guard.beginVerification()) {
    await observeWithCurrentLease(input)
    await publish(input, { step, phase: 'complete', summary: result.summary })
    input.guard.complete()
  }
  input.onStep(`verified: ${result.summary}`)
  return { ok: true, fallback: false, summary: result.summary, handoffs: result.handoffs }
}

/**
 * The page as the training data has it (capture.mjs: page.screenshot, JPEG quality 70): the
 * viewport at CSS pixels, so a Retina capture is scaled down to the page's own size.
 */
export async function captureBrowserAgentFrame(
  view: WebContentsView,
  driver: BrowserDriver
): Promise<Buffer> {
  let png: Buffer
  // A hidden view stops painting after a while; with no new frame, capturePage falls back to the
  // CDP screenshot, which then times out (25 Nov, every sandbox copy). Ask for a paint first, as
  // browser-vision-screen.ts does.
  view.webContents.invalidate()
  try {
    png = (
      await view.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
    ).toPNG()
  } catch (error) {
    if (!/current display surface not available for capture/i.test(String(error))) throw error
    png = await driver.captureScreenshot()
  }
  if (!png.length) png = await driver.captureScreenshot()
  const { width, height } = await driver.viewportSize()
  return sharp(png).resize({ width, height, fit: 'fill' }).jpeg({ quality: 70 }).toBuffer()
}

async function publish(
  input: BrowserPlaywrightTaskInput,
  observation: BrowserSemanticObservation
): Promise<void> {
  if (!input.onObservation) return
  try {
    await input.onObservation(observation)
  } catch (error) {
    input.onStep(
      `replay frame unavailable: ${compact(error instanceof Error ? error.message : String(error))}`
    )
  }
}

/**
 * A snapshot line without YAML quoting. Playwright quotes a line whose name has a colon:
 * `- 'checkbox "Mail from Notion: Trip" [ref=f3e12]'` reads as `- checkbox "…" [ref=f3e12]`.
 */
function plainLine(line: string): string {
  const quoted = /^(\s*- )'((?:[^']|'')*)'(:.*)?$/.exec(line)
  return quoted ? `${quoted[1]}${(quoted[2] ?? '').replaceAll("''", "'")}${quoted[3] ?? ''}` : line
}

function refLine(snapshot: string, ref: string): string | undefined {
  return snapshot
    .split('\n')
    .map(plainLine)
    .find((line) => REF_LINE.exec(line)?.[3] === ref)
}

/** A ref, or the first element whose snapshot line quotes the text. Points need vision. */
function resolveTarget(target: AgentTarget, snapshot: string): string | null {
  if (target.kind === 'ref') return target.ref
  if (target.kind === 'point') return null
  const quoted = JSON.stringify(target.text)
  for (const line of snapshot.split('\n').map(plainLine)) {
    const match = REF_LINE.exec(line)
    if (match && line.includes(quoted)) return match[3] ?? null
  }
  return null
}

function resolveValue(value: AgentValue | undefined, snapshot: string): string | null {
  return value && (value.kind === 'ref' || value.kind === 'point' || value.kind === 'text')
    ? resolveTarget(value, snapshot)
    : null
}

/** The decision shape the existing pointer and privacy checks read. */
function semanticDecision(
  action: SemanticDecision['action'],
  ref: string | null,
  snapshot: string,
  extra: Partial<SemanticDecision> = {}
): SemanticDecision {
  return {
    action,
    phase_id: null,
    element: ref ? (REF_LINE.exec(refLine(snapshot, ref) ?? '')?.[2] ?? ref) : null,
    ref,
    text: null,
    key: null,
    values: null,
    start_element: null,
    start_ref: null,
    end_element: null,
    end_ref: null,
    url: null,
    evidence_ref: null,
    evidence_text: null,
    reason: '',
    summary: '',
    ...extra
  }
}

const KEY_NAMES: Readonly<Record<string, string>> = {
  enter: 'Enter',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  space: 'Space',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  ctrl: 'Control',
  shift: 'Shift',
  alt: 'Alt'
}

/** A vocabulary key (`enter`, `cmd+c`, or Playwright's own `Enter`) as a Playwright key. */
export function playwrightKey(key: string): string {
  return key
    .split('+')
    .map((part) => {
      const lower = part.toLowerCase()
      if (lower === 'cmd') return process.platform === 'darwin' ? 'Meta' : 'Control'
      if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase()
      return KEY_NAMES[lower] ?? part
    })
    .join('+')
}

/**
 * One vocabulary action through Playwright MCP, as scripts/action-data/capture.mjs execute()
 * runs it for the training data. Playwright MCP settles 350 ms after each action.
 */
const SIGN_OUT = /\b(log ?out|log ?off|sign ?out|sign ?off)\b/i

/** A click whose target is a sign-out control. */
function signsOut(decision: SemanticDecision, snapshot: string): boolean {
  if (decision.action !== 'click' || !decision.ref) return false
  const line = snapshot.split('\n').find((row) => row.includes(`[ref=${decision.ref}]`)) ?? ''
  return SIGN_OUT.test(`${decision.element ?? ''} ${line.replace(/\[[^\]]*\]/g, '')}`)
}

/** The element's centre in the viewport, scrolled into view first (Playwright would scroll it for
 *  the action anyway). Null when the page cannot say. */
const BOX_OF = `(el) => {
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  const r = el.getBoundingClientRect()
  let x = r.left + r.width / 2
  let y = r.top + r.height / 2
  // An element inside an iframe (refs like f2e22): add each frame's own place in its parent, so
  // the point is in the top page, where the pointer is drawn.
  let view = el.ownerDocument.defaultView
  while (view && view.frameElement) {
    const f = view.frameElement.getBoundingClientRect()
    x += f.left + view.frameElement.clientLeft
    y += f.top + view.frameElement.clientTop
    view = view.parent
  }
  return JSON.stringify({ x, y })
}`

/**
 * Move the agent pointer onto the target before the action, so what the user sees matches what
 * happens. The snapshot carries no boxes, so the box projection found nothing and the pointer sat
 * in the corner while clicks landed elsewhere (Mac, 25 Nov). Best effort: never blocks the action.
 */
async function pointAtTarget(
  input: BrowserAgentTaskInput,
  decision: SemanticDecision,
  snapshot: string,
  signal: AbortSignal
): Promise<void> {
  const driver = input.activeDriver()
  if (!driver) return
  try {
    if (await driver.projectSemanticTarget(decision.ref ?? '', snapshot)) return
    if (!decision.ref) return
    const result = await input.session.call(
      'browser_evaluate',
      { function: BOX_OF, element: decision.element ?? decision.ref, target: decision.ref },
      signal
    )
    if (result.isError) {
      if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] pointer box error', result.text.slice(0, 200))
      return
    }
    const raw = evaluateResult(result.text)
    const point = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { x: number; y: number } | null
    if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] pointer', decision.ref, JSON.stringify(point))
    if (point) await driver.pointAt(point.x, point.y)
  } catch (error) {
    // The pointer is a visual: the action goes ahead.
    if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] pointer failed', String(error))
  }
}

async function executeAgentAction(
  input: BrowserAgentTaskInput,
  action: AgentAction,
  observed: string
): Promise<AgentActionOutcome> {
  // Before the lease: the question pauses the task, and the answer starts a fresh lease.
  const approved = await askBeforeCommit(input, action, observed)
  if (approved === null) {
    return { isError: true, text: 'not done: the page changed while waiting for approval' }
  }
  const snapshot = approved
  const lease = input.guard.currentActionLease()
  if (!input.guard.canActuate(lease.epoch)) return { isError: true, text: 'the user has control' }
  const signal = combinedSignal(input.signal, lease.signal)
  const [first, second] = action.args
  const target = resolveValue(first, snapshot)
  const text = (value: AgentValue | undefined): string =>
    value && 'value' in value ? String(value.value) : ''
  const ref = (decision: SemanticDecision): { element: string; target: string } => ({
    element: decision.element ?? '',
    target: decision.ref ?? ''
  })

  const run = async (
    decision: SemanticDecision | null,
    call: () => Promise<PlaywrightToolResult>
  ): Promise<AgentActionOutcome> => {
    if (
      decision?.ref === null &&
      decision.action !== 'navigate' &&
      decision.action !== 'press_key'
    ) {
      return { isError: true, text: 'not_found target' }
    }
    if (decision && isPrivateSemanticTarget(decision, snapshot)) {
      return { isError: true, text: 'blocked sensitive_field' }
    }
    // Signing out is never a step toward a task unless the task asks for it: the actor logged out
    // to "reach the login page", the Vault signed back in, 44 times over (25 Nov).
    if (decision && signsOut(decision, snapshot) && !SIGN_OUT.test(input.goal)) {
      return { isError: true, text: 'blocked sign_out: signing out is not part of the task' }
    }
    if (decision) await pointAtTarget(input, decision, snapshot, signal)
    if (!input.guard.canActuate(lease.epoch)) return { isError: true, text: 'the user has control' }
    input.guard.countStep()
    try {
      const result = await call()
      return { isError: result.isError, text: result.text }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (lease.signal.aborted) return { isError: true, text: 'the user took control' }
      if (decision && isUncertainActionTimeout(decision, message)) {
        return { isError: true, timeout: true, text: message }
      }
      return { isError: true, text: message }
    }
  }

  // A click on the sites bar opens that site.
  const siteUrl = action.name === 'click' ? siteBarUrl(snapshot, target ?? undefined) : null
  if (siteUrl) {
    const decision = semanticDecision('navigate', null, snapshot, { url: siteUrl })
    return run(decision, () => input.session.call('browser_navigate', { url: siteUrl }, signal))
  }

  switch (action.name) {
    case 'click':
    case 'focus': {
      const decision = semanticDecision('click', target, snapshot)
      return run(decision, () => clickWithFallback(input.session, ref(decision), signal))
    }
    case 'check':
    case 'uncheck': {
      const decision = semanticDecision('click', target, snapshot)
      const checked = /\[checked\]/.test(refLine(snapshot, target ?? '') ?? '')
      if (target && checked === (action.name === 'check')) {
        return { isError: false, text: `already ${action.name}ed` }
      }
      return run(decision, () => clickWithFallback(input.session, ref(decision), signal))
    }
    case 'type':
    case 'clear': {
      if (action.name === 'type' && action.args.length === 1) {
        return { isError: true, text: 'unsupported type without a target' }
      }
      const value = action.name === 'clear' ? '' : text(second)
      const decision = semanticDecision('type', target, snapshot, { text: value })
      const iso = action.name === 'type' ? isoDate(value, input.goal) : null
      if (iso && decision.ref) {
        const set = await run(decision, () =>
          input.session.call('browser_evaluate', { function: SET_DATE(iso), element: decision.element ?? decision.ref, target: decision.ref }, signal)
        )
        if (!set.isError && /set \d{4}-/.test(set.text)) {
          // In words: a model compares "11 Dec" with "11 December".
          return { isError: false, text: `date set to ${dateWords(iso)}` }
        }
      }
      return run(decision, () =>
        input.session.call(
          'browser_type',
          { ...ref(decision), text: value, submit: false, slowly: false },
          signal
        )
      )
    }
    case 'select': {
      const decision = semanticDecision('select_option', target, snapshot, {
        values: [text(second)]
      })
      return run(decision, () =>
        input.session.call(
          'browser_select_option',
          { ...ref(decision), values: [text(second)] },
          signal
        )
      )
    }
    case 'move': {
      const decision = semanticDecision('hover', target, snapshot)
      return run(decision, () => input.session.call('browser_hover', ref(decision), signal))
    }
    case 'drag': {
      const end = resolveValue(second, snapshot)
      if (!end) return { isError: true, text: 'not_found target' }
      const decision = semanticDecision('drag', target, snapshot, {
        start_ref: target,
        end_ref: end
      })
      const endElement = semanticDecision('hover', end, snapshot).element ?? end
      return run(decision, () =>
        input.session.call(
          'browser_drag',
          { startElement: decision.element, startTarget: target, endElement, endTarget: end },
          signal
        )
      )
    }
    case 'press': {
      const key = playwrightKey(text(first))
      const decision = semanticDecision('press_key', null, snapshot, { key })
      return run(decision, () => input.session.call('browser_press_key', { key }, signal))
    }
    case 'goto': {
      let url: string
      try {
        url = safeWebUrl(text(first))
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) }
      }
      const decision = semanticDecision('navigate', null, snapshot, { url })
      return run(decision, () => input.session.call('browser_navigate', { url }, signal))
    }
    case 'back':
      return run(null, () => input.session.call('browser_navigate_back', {}, signal))
    case 'forward':
    case 'reload':
      return run(null, () =>
        input.session.call(
          'browser_evaluate',
          {
            function:
              action.name === 'forward'
                ? `() => { history.forward(); return 'forward' }`
                : `() => { location.reload(); return 'reloaded' }`
          },
          signal
        )
      )
    case 'new_tab': {
      let url: string | undefined
      if (first) {
        try {
          url = safeWebUrl(text(first))
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : String(error) }
        }
      }
      return run(null, () =>
        input.session.call('browser_tabs', { action: 'new', ...(url ? { url } : {}) }, signal)
      )
    }
    case 'switch_tab': {
      const index = Number(text(first))
      const outcome = await run(null, () =>
        input.session.call('browser_tabs', { action: 'select', index }, signal)
      )
      if (!outcome.isError) input.browser?.showTab(index)
      return outcome
    }
    case 'close_tab':
      return run(null, () => input.session.call('browser_tabs', { action: 'close' }, signal))
    case 'upload': {
      const file = input.browser?.uploadPath(text(second))
      if (!file) return { isError: true, text: 'not_found file in the uploads folder' }
      const decision = semanticDecision('click', target, snapshot)
      const opened = await run(decision, () =>
        clickWithFallback(input.session, ref(decision), signal)
      )
      if (opened.isError) return opened
      return run(null, () => input.session.call('browser_file_upload', { paths: [file] }, signal))
    }
    case 'scroll_down':
    case 'scroll_up': {
      // Same as capture.mjs: 80% of the viewport, so the next screen overlaps the last.
      const sign = action.name === 'scroll_up' ? '-' : ''
      return run(null, () =>
        input.session.call(
          'browser_evaluate',
          {
            function: `() => { window.scrollBy(0, ${sign}Math.round(innerHeight * 0.8)); return 'scrolled' }`
          },
          signal
        )
      )
    }
    case 'scroll_to': {
      // The trained actor's way to bring an element into view (its 5th most used action).
      const decision = semanticDecision('click', target, snapshot)
      return run(decision, () =>
        input.session.call(
          'browser_evaluate',
          {
            ...ref(decision),
            function:
              '(element) => { element.scrollIntoView({ block: "center" }); return "scrolled" }'
          },
          signal
        )
      )
    }
    case 'wait': {
      await delay(Math.min(Math.max(Number(text(first)) || 0, 0), MAX_WAIT_MS), undefined, {
        signal
      })
      return { isError: false, text: 'ok' }
    }
    case 'wait_idle':
      return waitIdle(input, signal)
    default:
      return { isError: true, text: `unsupported ${action.name}` }
  }
}

/** Actions the executor carries out with a click on their target (executeAgentAction). */
const CLICKING_ACTIONS = new Set(['click', 'focus', 'check', 'uncheck', 'upload'])

/** The commit this action would make (browser-commit-gate.ts), or null. */
async function commitOf(
  input: BrowserAgentTaskInput,
  action: AgentAction,
  snapshot: string
): Promise<string | null> {
  const [first] = action.args
  if (CLICKING_ACTIONS.has(action.name)) {
    const ref = resolveValue(first, snapshot)
    return ref ? commitClick(refLine(snapshot, ref)) : null
  }
  if (action.name === 'press' && first && 'value' in first) {
    return commitKeyPress(input.session, playwrightKey(String(first.value)), snapshot, input.signal)
  }
  return null
}

/**
 * Send, pay and delete ask first (browser-commit-gate.ts). The task waits on the person's
 * Continue; Stop ends it. A sandbox test profile goes straight on.
 *
 * Returns the snapshot the action runs against: the same one when nothing was asked, a fresh
 * read after Continue (the guard wants a fresh look before the task acts again, and the page may
 * have changed while the question waited), or null when the action would no longer make the
 * commit the person approved.
 */
async function askBeforeCommit(
  input: BrowserAgentTaskInput,
  action: AgentAction,
  snapshot: string
): Promise<string | null> {
  if (input.sandboxProfile || input.bypassPermissions) return snapshot
  const what = await commitOf(input, action, snapshot)
  if (!what) return snapshot
  const why = `Approve "${what}"? Press Continue to let it, or Stop.`
  input.onStep(`asking before "${what}"`)
  noteBenchAsk(what, pageUrl(snapshot))
  await input.waitForUser(why, input.signal)
  input.signal?.throwIfAborted()
  const fresh = await observeWithCurrentLease(input)
  if (fresh.isError || (await commitOf(input, action, fresh.text)) !== what) {
    input.onStep(`did not ${what}: the page changed while waiting for approval`)
    return null
  }
  return fresh.text
}

/** Screen and network stop changing: two snapshot reads in a row match. */
async function waitIdle(
  input: BrowserAgentTaskInput,
  signal: AbortSignal
): Promise<AgentActionOutcome> {
  const deadline = Date.now() + IDLE_MS
  let previous = (await input.session.snapshot(signal)).text
  while (Date.now() < deadline) {
    await delay(IDLE_READ_MS, undefined, { signal })
    const next = (await input.session.snapshot(signal)).text
    if (next === previous) return { isError: false, text: 'ok' }
    previous = next
  }
  return { isError: true, timeout: true, text: 'wait_idle the page kept changing' }
}

// ---------- reaction recorder: did the page react to the action, and how ----------
// scripts/action-data/e2e/REACTION_SIGNALS.md lists the signals. The recorder starts in the page
// before an action and is read once the page is quiet: navigation, scroll and document growth,
// elements added or removed, dialogs / menus / listboxes / alerts, ARIA state changes, text
// changes (digits ignored, so timers do not count) and focus or value changes.

/** Installs the recorder on the page. False when the page could not take it (it is navigating). */
async function armReaction(input: BrowserAgentTaskInput): Promise<boolean> {
  return (await readPage(input, ARM_REACTION).catch(() => null)) === 'armed'
}

const ARM_REACTION = `() => {
  const old = window.__ogadReaction; if (old && old.observer) old.observer.disconnect()
  const overlay = /^(dialog|alertdialog|alert|status|menu|menubar|listbox|tooltip)$/
  const r = { url: location.href, scrollY: window.scrollY, height: document.documentElement.scrollHeight,
    focus: document.activeElement ? document.activeElement.tagName + '|' + (document.activeElement.id || '') : '',
    added: 0, removed: 0, states: 0, text: 0, noise: 0, overlays: [], submitted: false, last: Date.now() }
  const isOverlay = (n) => n.nodeType === 1 && (overlay.test(n.getAttribute('role') || '') || (n.tagName === 'DIALOG' && n.open) || n.getAttribute('aria-modal') === 'true')
  const name = (n) => (n.getAttribute('aria-label') || n.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40)
  r.observer = new MutationObserver((list) => {
    r.last = Date.now()
    for (const m of list) {
      if (m.type === 'childList') {
        r.added += m.addedNodes.length; r.removed += m.removedNodes.length
        for (const n of m.addedNodes) if (n.nodeType === 1) {
          if (isOverlay(n)) r.overlays.push((n.getAttribute('role') || 'dialog') + ' ' + name(n))
          else for (const c of n.querySelectorAll('[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=alert],[role=tooltip],dialog[open]')) r.overlays.push((c.getAttribute('role') || 'dialog') + ' ' + name(c))
        }
      } else if (m.type === 'attributes') {
        if (/^(aria-|open$|hidden$|disabled$|value$|checked$)/.test(m.attributeName)) {
          r.states += 1
          if (m.attributeName === 'open' || m.attributeName === 'aria-hidden' || m.attributeName === 'hidden') { if (isOverlay(m.target)) r.overlays.push((m.target.getAttribute('role') || 'dialog') + ' ' + name(m.target)) }
        } else r.noise += 1
      } else if (m.type === 'characterData') {
        if (String(m.oldValue || '').replace(/\\d/g, '') !== String(m.target.data || '').replace(/\\d/g, '')) r.text += 1
      }
    }
  })
  r.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true, characterDataOldValue: true })
  addEventListener('submit', () => { r.submitted = true; r.last = Date.now() }, { capture: true, once: true })
  addEventListener('input', () => { r.last = Date.now(); r.states += 1 }, { capture: true })
  window.__ogadReaction = r
  return 'armed'
}`

const READ_REACTION = `() => {
  const r = window.__ogadReaction
  if (!r) return JSON.stringify({ navigated: true })
  const focus = document.activeElement ? document.activeElement.tagName + '|' + (document.activeElement.id || '') : ''
  return JSON.stringify({ navigated: location.href !== r.url, scroll: window.scrollY - r.scrollY,
    grew: document.documentElement.scrollHeight - r.height, added: r.added, removed: r.removed, states: r.states,
    text: r.text, overlays: r.overlays.slice(0, 3), submitted: r.submitted, focus: focus !== r.focus, quietMs: Date.now() - r.last })
}`

interface Reaction {
  readonly changed: boolean
  readonly summary: string
}

/** Reads the recorder once the page is quiet (300 ms without a change, at most 3 s). */
async function readReaction(input: BrowserAgentTaskInput): Promise<Reaction | null> {
  const deadline = Date.now() + 3_000
  for (;;) {
    const seen = (await readPage(input, READ_REACTION).catch(() => null)) as {
      navigated?: boolean
      scroll?: number
      grew?: number
      added?: number
      removed?: number
      states?: number
      text?: number
      overlays?: string[]
      submitted?: boolean
      focus?: boolean
      quietMs?: number
    } | null
    if (!seen || typeof seen !== 'object') return null
    if ((seen.quietMs ?? 1_000) < 300 && Date.now() < deadline && !seen.navigated) {
      await delay(150, undefined, { signal: input.signal })
      continue
    }
    const parts: string[] = []
    if (seen.navigated) parts.push('new page')
    if (seen.overlays?.length) parts.push(`${seen.overlays[0]} opened`)
    if (seen.submitted) parts.push('form sent')
    if (Math.abs(seen.scroll ?? 0) > 50) parts.push(`scrolled ${Math.round(seen.scroll ?? 0)}px`)
    if ((seen.grew ?? 0) > 100) parts.push('more content loaded')
    if ((seen.added ?? 0) + (seen.removed ?? 0) > 0)
      parts.push(`${seen.added ?? 0} added, ${seen.removed ?? 0} removed`)
    if ((seen.states ?? 0) > 0) parts.push('state changed')
    if ((seen.text ?? 0) > 0) parts.push('text changed')
    if (seen.focus) parts.push('focus moved')
    return { changed: parts.length > 0, summary: parts.join(', ') || 'no reaction' }
  }
}

/**
 * The value a browser_evaluate function returned. Playwright MCP prints it JSON-encoded under
 * "### Result"; the recorder's functions return JSON text, so it is decoded twice.
 */
function evaluateResult(text: string): unknown {
  const section = /### Result\s*\n([\s\S]*?)(?:\n###|$)/.exec(text)?.[1]?.trim() ?? text.trim()
  try {
    return decodeJsonText(JSON.parse(section))
  } catch {
    return null
  }
}

/** A page function's value: JSON text is decoded, other text kept as it is. */
function decodeJsonText(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** The page address from the snapshot header ("- Page URL: …"). */
function pageUrl(snapshot: string): string {
  return /^- Page URL: (\S+)/m.exec(snapshot)?.[1] ?? ''
}

async function scrollPosition(input: BrowserAgentTaskInput): Promise<number> {
  const value = Number(await readPage(input, '() => String(window.scrollY)').catch(() => 0))
  return Number.isFinite(value) ? value : 0
}

/**
 * Runs a read-only page function and returns its value, JSON text decoded. It goes straight to
 * the page over the driver's CDP session; only without a driver does it take Playwright MCP's
 * browser_evaluate, which waits its settle time (~400 ms) after every call. Throws when it failed.
 */
async function readPage(input: BrowserAgentTaskInput, fn: string): Promise<unknown> {
  input.signal?.throwIfAborted()
  const driver = input.activeDriver()
  if (driver) return decodeJsonText(await driver.evaluate(fn))
  const result = await input.session.call('browser_evaluate', { function: fn }, input.signal)
  if (result.isError) throw new Error(result.text.slice(0, 200))
  return evaluateResult(result.text)
}

// ---------- cookie and consent banners: reject non-essential when offered, else accept ----------

const REJECT =
  /^(reject( all)?( cookies)?|decline( all)?|deny( all)?|refuse( all)?|only (necessary|essential)( cookies)?|(use )?(strictly )?necessary( cookies)? only|disagree)$/i
const ACCEPT =
  /^(accept( all)?( cookies)?|allow( all)?( cookies)?|i agree|agree( and continue)?|got it|i accept|ok(ay)?)$/i

/** Closes a cookie or consent banner once per site. True when it clicked a button. */
async function dismissConsent(
  input: BrowserAgentTaskInput,
  snapshot: string,
  seen: Set<string>
): Promise<boolean> {
  if (!/cookie|consent|gdpr|privacy preferences/i.test(snapshot)) return false
  let origin = ''
  try {
    origin = new URL(pageUrl(snapshot)).origin
  } catch {
    /* no URL in the header */
  }
  if (seen.has(origin)) return false
  const buttons = snapshot
    .split('\n')
    .map(plainLine)
    .map((line) => /^\s*- button "([^"]+)"[^\n]*\[ref=((?:f\d+)?e\d+)\]/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
  for (const [choice, pattern] of [
    ['reject', REJECT],
    ['accept', ACCEPT]
  ] as const) {
    const hit = buttons.find((m) => pattern.test((m[1] ?? '').trim()))
    if (!hit) continue
    seen.add(origin)
    const result = await clickWithFallback(
      input.session,
      { element: hit[1] ?? '', target: hit[2] ?? '' },
      input.signal
    ).catch(() => null)
    if (result && !result.isError) {
      input.onStep(`closed the cookie banner (${choice})`)
      return true
    }
  }
  return false
}
