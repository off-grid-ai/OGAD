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
  type AgentLoopResult,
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
import { focusImage } from './browser-agent-focus'
import { vaultSiteLinks, vaultSites } from './browser-vault-fill'
import { sourceText, taskSource, taskWithSource } from './browser-agent-source'
import { buttonChoices, clickName, isOneShot, missingAnchored, missingFacts, pagePlace } from './browser-agent-checks'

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

/**
 * A made-up address on one of the user's sites goes to that site's home page instead (25 Nov:
 * "offgrid-air.test/flights", "/flight-search", "/?_task=forms", all 404s). An address the page
 * shows (a link, the page itself) or on another site goes as asked.
 */
function knownAddress(url: string, snapshot: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  // "www.offgrid-air.test" is the user's "offgrid-air.test" (25 Nov).
  const bare = `${parsed.protocol}//${parsed.host.replace(/^www\./, '')}/`
  const path = url.replace(parsed.origin, '')
  if (snapshot.includes(url) || (path.length > 1 && snapshot.includes(path))) return url
  if (snapshot.includes(`/url: ${bare}`)) return bare
  return url
}

/** The address of a sites-bar link, for a click on its ref; null for the page's own refs. */
function siteBarUrl(snapshot: string, ref: string | undefined): string | null {
  const n = Number(/^e(\d+)$/.exec(ref ?? '')?.[1])
  if (!(n >= SITE_REF_BASE)) return null
  const lines = snapshot.split('\n')
  const at = lines.findIndex((line) => line.includes(`[ref=${ref}]`))
  return at < 0 ? null : (/\/url: (https:\/\/\S+)/.exec(lines[at + 1] ?? '')?.[1] ?? null)
}

/**
 * Run the task in the mode it needs (browser-agent-source.ts): a task that says what to do runs
 * once; a task that points to a source ("what Sam asked in his email") first opens and reads it,
 * then runs as the user's goal with the source's words quoted, once the user approves that.
 */
async function runTaskPhases(
  input: BrowserAgentTaskInput,
  ports: AgentLoopPorts<Buffer>,
  lastRead: () => string,
  nested: { nested?: object },
  onGoal: (goal: string) => void
): Promise<AgentLoopResult> {
  const source = taskSource(input.goal)
  if (!source) return runAgentLoop<Buffer>({ goal: await goalWithSites(input.goal), ...nested }, ports)
  input.onStep(`Reading ${source.name} first`)
  console.log('[web-use][agent] source phase', { goal: source.findGoal })
  // Reading is done when the source's words are on screen: the harness sees that, the evaluator
  // does not (25 Nov: the email open, "continue" eleven times, scrolling until the loop guard).
  const readPorts: AgentLoopPorts<Buffer> = {
    ...ports,
    confirmEarlySuccess: false,
    answerer: undefined,
    evaluator: async (request, image) => {
      if (sourceText(lastRead(), input.goal)) {
        return `<think></think>success(${JSON.stringify(`read ${source.name}`)})`
      }
      // Done means its words are on screen, not its subject in a list (25 Nov: success on the
      // search results, nothing read, the task fell back to a plan made blind).
      const verdict = await ports.evaluator(request, image)
      return /^(<think>[\s\S]*?<\/think>)?\s*success\(/.test(verdict)
        ? `<think></think>replan(${JSON.stringify(`${source.name} is not open yet: open it`)})`
        : verdict
    }
  }
  let found = await runAgentLoop<Buffer>({ goal: await goalWithSites(source.findGoal) }, readPorts)
  let text = found.outcome === 'success' ? sourceText(lastRead(), input.goal) : ''
  // One more try: a slip (a click on a ref no longer on the page, three times) ended the read, and a
  // plan made blind sent the travel desk an invented mail (25 Nov, runs 4 and 13).
  if (!text) {
    console.log('[web-use][agent] source read again', { outcome: found.outcome })
    found = await runAgentLoop<Buffer>({ goal: await goalWithSites(source.findGoal) }, readPorts)
    text = found.outcome === 'success' ? sourceText(lastRead(), input.goal) : ''
  }
  console.log('[web-use][agent] source read', { outcome: found.outcome, chars: text.length })
  if (process.env.OFFGRID_WEBUSE_BENCH) console.log('[web-use][trace] source text', JSON.stringify(text))
  // Still nothing: stop and say so. Doing "what Sam asked" without his words is guessing.
  if (!text) {
    return { outcome: 'fail', summary: `I could not read ${source.name}'s message, so I did not act on it.`, actions: found.actions, handoffs: found.handoffs }
  }
  const task = taskWithSource(input.goal, source, text)
  // Someone else's words would steer the task: in 'ask' mode the user approves them first
  // (prompt injection); 'bypass' and sandbox profiles go ahead.
  if (!input.bypassPermissions && !input.sandboxProfile) {
    const who = `${source.name[0]!.toUpperCase()}${source.name.slice(1)}`
    input.onStep(`asking before following ${source.name}`)
    await input.waitForUser(`${who} is telling me to: "${text}". Approve? Press Continue to do it, or Stop.`, input.signal)
    input.signal?.throwIfAborted()
  }
  input.onStep(`From ${source.name}: ${text}`)
  // Plan the doing from a new tab, where the page is the user's sites and nothing else: which site
  // a step belongs to is then a link on the page, as in training. Planned from the source's own
  // app, every step stayed there (25 Nov: "search flights" in the mail app's search box).
  await input.session.call('browser_navigate', { url: 'about:blank' }, input.signal).catch(() => null)
  // The new tab is blank to the eye while the task is planned (Mac 26 Nov: "the screen where it's
  // working is blank", it looks stuck): a status card is painted on it, hidden from the page's
  // accessibility tree, so the snapshot the planner reads is still the bare sites page.
  await input.session.call('browser_evaluate', { function: PLANNING_CARD(text) }, input.signal).catch(() => null)
  onGoal(task)
  // Flat: the plan from the source is already concrete; a sub-planner per step re-planned each one
  // from the mail app ("Open Sandbox mail, enter offgrid-mail.test as the email address", 25 Nov).
  return runAgentLoop<Buffer>({ goal: await goalWithSites(task), ...nested }, ports)
}

/**
 * Plan steps that only open one of the user's sites go: the planner picks the site badly (25 Nov:
 * "1 Open Sandbox mail, 2 Book a nonstop flight" from a new tab), the actor picks it well from the
 * sites bar when it gets the real step ("Book a nonstop flight" -> Sandbox airline). Numbers stay
 * in order from the first step's own number.
 */
export function withoutSiteSteps(reply: string, siteTitles: readonly string[]): string {
  if (!siteTitles.length) return reply
  const think = /^<think>[\s\S]*?<\/think>/.exec(reply)?.[0] ?? ''
  const lines = reply.slice(think.length).split('\n')
  const step = /^(\d+) (.*?)( \| check: .*)?$/
  const first = Number(step.exec(lines[0] ?? '')?.[1])
  if (!Number.isFinite(first)) return reply
  const opensSite = (title: string): boolean =>
    siteTitles.some((site) => new RegExp(`^(open|go to|visit|navigate to) (the )?${site.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( (site|page|app))?$`, 'i').test(title.trim()))
  const kept = lines.filter((line) => {
    const m = step.exec(line)
    return !m || !opensSite(m[2]!)
  })
  // A plan of only site steps stays as it was: something must run.
  if (!kept.some((line) => step.test(line))) return reply
  let n = first
  return think + kept.map((line) => (step.test(line) ? line.replace(/^\d+/, String(n++)) : line)).join('\n')
}

async function goalWithSites(goal: string): Promise<string> {
  const sites = await vaultSites().catch(() => [])
  const sep = /[.!?]$/.test(goal.trim()) ? ' ' : '. '
  // The models do not know today: "11 December" became 11/12/2025 (25 Nov 2026).
  const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const known = [`today is ${today}`, ...(sites.length ? [`your accounts: ${sites.join('; ')}`] : [])]
  return `${goal.trim()}${sep}Known: ${known.join('; ')}.`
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
/**
 * A card on the blank planning tab: what the task is, that it is being planned. aria-hidden, so the
 * accessibility snapshot of the page stays empty (the planner is trained on the bare sites page).
 */
export const PLANNING_CARD = (task: string): string => `() => {
  const old = document.getElementById('offgrid-planning'); if (old) old.remove();
  const card = document.createElement('div');
  card.id = 'offgrid-planning';
  card.setAttribute('aria-hidden', 'true');
  card.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#0b0f0d;color:#e6efe9;font:15px/1.5 system-ui,sans-serif;';
  const box = document.createElement('div');
  box.style.cssText = 'max-width:560px;padding:28px 32px;border:1px solid #1f3a2c;border-radius:14px;background:#101814;';
  const head = document.createElement('div');
  head.textContent = 'Planning the task';
  head.style.cssText = 'font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#4ade80;margin-bottom:10px;';
  const dot = document.createElement('span');
  dot.style.cssText = 'display:inline-block;width:8px;height:8px;border-radius:50%;background:#4ade80;margin-right:8px;animation:offgridPulse 1.2s ease-in-out infinite;';
  head.prepend(dot);
  const body = document.createElement('div');
  body.textContent = ${JSON.stringify(task.slice(0, 600))};
  body.style.cssText = 'color:#c8d6ce;';
  const style = document.createElement('style');
  style.textContent = '@keyframes offgridPulse{0%,100%{opacity:.3}50%{opacity:1}}';
  box.append(head, body);
  card.append(style, box);
  document.documentElement.append(card);
  return true;
}`

const SET_DATE = (iso: string): string => `(el) => {
  if (!el || !/^(date|datetime-local|month)$/.test(el.type)) return 'not a date field'
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(el, el.type === 'month' ? ${JSON.stringify(iso)}.slice(0, 7) : ${JSON.stringify(iso)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return 'set ' + el.value
}`
import { encodeTaskExecutionPlan, encodeTaskPhase } from '../../shared/task-execution-plan'
import { commitClick, commitKey } from './browser-commit-gate'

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

/**
 * Tell the models when the task is back on a page it already opened twice, the loop the round-12+
 * traces get stuck in. On by default (Mac, 22 Nov); OFFGRID_AGENT_VISIT_HINT=0 turns it off, for
 * the with/without A/B against models trained before the line existed.
 */
function withVisitHint(snapshot: string, count: number): string {
  if (process.env.OFFGRID_AGENT_VISIT_HINT === '0' || count < 3) return snapshot
  return snapshot.replace(
    /^(- Page URL: \S+)$/m,
    `$1\n- You have opened this page ${count} times in this task`
  )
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
  // The current top-level step, and the one-shot buttons that already worked on each page.
  let stepNow = ''
  /** The task the loop runs now: the user's, or in the doing phase what the source asked. */
  let goalNow = input.goal
  const pressed = new Map<string, string>()
  const commitBlocks = new Map<string, number>()
  let siteTitles: string[] = []
  // The last page the agent read: the source's words come from it after the reading phase.
  let lastRead = ''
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
    lastRead = read.text
    if (!sitesBar) {
      const sites = await vaultSiteLinks().catch(() => [])
      siteTitles = sites.map((site) => site.title)
      sitesBar = sitesBarLines(sites)
    }
    const url = pageUrl(read.text)
    return {
      snapshot: withSitesBar(withVisitHint(read.text, input.browser?.visits(url) ?? 0), sitesBar),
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
    // The vision roles see the screenshot zoomed to the elements their page view keeps.
    const shown =
      image && (role === 'actor' || role === 'evaluator')
        ? await focusImage(request, image, (fn) => readPage(input, fn)).catch(() => image)
        : image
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
  // moves with the evaluator. The task screen shows at most 7 stages; a longer plan shows its first 7.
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
      planner: async (request, options) => {
        const reply = await model('planner', request, null, options?.sample ? 0.7 : 0)
        return /\nDONE:\n/.test(request) ? withoutSiteSteps(reply, siteTitles) : reply
      },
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
        // Before an action that cannot be taken back (25 Nov: London to Lisbon booked for
        // Amsterdam; "Add one checked bag" pressed seven times).
        const ref = action.name === 'click' ? resolveValue(action.args[0], snapshot) : null
        const line = ref ? refLine(snapshot, ref) : undefined
        const name = clickName(line)
        const key = `${pagePlace(pageUrl(snapshot))} ${name}`
        if (isOneShot(name) && pressed.get(key) === buttonChoices(snapshot, ref!)) {
          return { isError: true, text: `blocked: "${name}" was already done with these choices; change a choice first, or go on to the next step` }
        }
        // The task's own values first, every time: a wrong place or date is never paid for.
        const wrong = name && commitClick(line) ? missingAnchored(goalNow, snapshot) : []
        if (wrong.length) {
          return {
            isError: true,
            text: `blocked: this page does not show ${wrong.join(', ')} from the task; go back and set ${wrong.length > 1 ? 'them' : 'it'} before "${name}"`
          }
        }
        if (name && commitClick(line) && stepNow) {
          const missing = missingFacts(stepNow, snapshot)
          const tries = commitBlocks.get(stepNow) ?? 0
          // Twice at most per step: a page may name a fact another way.
          if (missing.length && tries < 2) {
            commitBlocks.set(stepNow, tries + 1)
            return {
              isError: true,
              text: `blocked: the page does not show ${missing.join(', ')} from the step; fix it before "${name}"`
            }
          }
        }
        step += 1
        input.onProgress(step, 'acting', action.line)
        const armed = await armReaction(input)
        let outcome = await executeAgentAction(input, action, snapshot)
        // A blocked made-up address searches for the step instead, as a browser's address bar does
        // with words (25 Nov: "www.airline.com/plans" then the shop, never the user's airline).
        if (action.name === 'goto' && /^blocked: this browser does not open/.test(outcome.text) && stepNow) {
          const search = `https://www.google.com/search?q=${encodeURIComponent(stepNow)}`
          const found = await input.session.call('browser_navigate', { url: search }, input.signal).catch(() => null)
          if (found && !found.isError) {
            outcome = { isError: false, text: `that address is not open here; searched for the step instead` }
          }
        }
        if (isOneShot(name) && !outcome.isError) pressed.set(key, buttonChoices(snapshot, ref!))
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
          stepNow = event.plan[event.current - 1]?.title ?? ''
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
  const result = await runTaskPhases(input, ports, () => lastRead, nested, (goal) => {
    goalNow = goal
    // The source was read: its milestones are done and stay listed above the doing plan.
    carried = [...carried, ...ownTitles]
    ownTitles = []
  })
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
  snapshot: string
): Promise<AgentActionOutcome> {
  // Before the lease: the question pauses the task, and the answer starts a fresh lease.
  await askBeforeCommit(input, action, snapshot)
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
          // In words, and against the task's own dates: a model compares "11 Dec" with "11 December".
          const [, mm, dd] = iso.split('-').map(Number)
          const named = namedDates(input.goal)
          const off = named.length && !named.some(([m, d]) => m === mm && d === dd)
          const said = named[0] ? `${named[0][1]} ${MONTHS[named[0][0] - 1]}` : ''
          return { isError: false, text: `date set to ${dateWords(iso)}${off ? `; still open: the task says ${said}` : ''}` }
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
      url = knownAddress(url, snapshot)
      const decision = semanticDecision('navigate', null, snapshot, { url })
      const outcome = await run(decision, () => input.session.call('browser_navigate', { url }, signal))
      // A site this browser does not open says so plainly: the raw Chromium error read as a glitch
      // and the same address was tried 6 times (25 Nov, google.com in a sandbox profile).
      return outcome.isError && /ERR_BLOCKED_BY_CLIENT/.test(outcome.text)
        ? { ...outcome, text: `blocked: this browser does not open ${new URL(url).host}; use one of your sites` }
        : outcome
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

/**
 * Send, pay and delete ask first (browser-commit-gate.ts). The task waits on the person's
 * Continue; Stop ends it. A sandbox test profile goes straight on.
 */
async function askBeforeCommit(
  input: BrowserAgentTaskInput,
  action: AgentAction,
  snapshot: string
): Promise<void> {
  if (input.sandboxProfile || input.bypassPermissions) return
  const [first] = action.args
  let what: string | null = null
  if (action.name === 'click' || action.name === 'dblclick') {
    const ref = resolveValue(first, snapshot)
    what = ref ? commitClick(refLine(snapshot, ref)) : null
  } else if (action.name === 'press' && first && 'value' in first) {
    what = commitKey(playwrightKey(String(first.value))) ? 'Send' : null
  }
  if (!what) return
  const why = `Approve "${what}"? Press Continue to let it, or Stop.`
  input.onStep(`asking before "${what}"`)
  noteBenchAsk(what, pageUrl(snapshot))
  await input.waitForUser(why, input.signal)
  input.signal?.throwIfAborted()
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
