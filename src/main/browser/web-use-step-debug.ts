import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Bench step-through: with OFFGRID_WEBUSE_STEP=<dir>, the run pauses before every action.
 * Each round writes <dir>/round-N.md (plan, what the models said, the action about to run) and
 * round-N.png (the page), then waits for <dir>/go-N. Its text is the reviewer's word: empty or
 * "continue" runs the action; anything else holds it and reaches the loop as the user's note.
 */
const dir = process.env.OFFGRID_WEBUSE_STEP ?? ''

export const stepDebug = {
  on: dir !== '',
  round: 0,
  lines: [] as string[],
  plan: '',
  subPlan: '',
  image: null as Buffer | null
}

export function noteDebug(line: string): void {
  if (stepDebug.on) stepDebug.lines.push(line)
}

export function planText(plan: readonly { title: string }[], current: number): string {
  return plan.map((s, i) => `${i + 1 < current ? '[x]' : i + 1 === current ? '[>]' : '[ ]'} ${i + 1} ${s.title}`).join('\n')
}

/** Pauses until the reviewer answers; returns their note, or '' to go on. */
export async function pauseRound(action: string, target: string | undefined, signal?: AbortSignal): Promise<string> {
  if (!stepDebug.on) return ''
  mkdirSync(dir, { recursive: true })
  const n = ++stepDebug.round
  if (stepDebug.image) writeFileSync(join(dir, `round-${n}.png`), stepDebug.image)
  writeFileSync(
    join(dir, `round-${n}.md`),
    [
      `# Round ${n}`,
      '## Plan',
      stepDebug.plan || '(none yet)',
      ...(stepDebug.subPlan ? ['## Sub-plan', stepDebug.subPlan] : []),
      '## Since last round',
      ...(stepDebug.lines.length ? stepDebug.lines : ['(nothing)']),
      '## About to run',
      `${action}${target ? `  ->  ${target.trim()}` : ''}`
    ].join('\n')
  )
  writeFileSync(join(dir, 'waiting'), String(n))
  const go = join(dir, `go-${n}`)
  while (!existsSync(go)) {
    signal?.throwIfAborted()
    await delay(500)
  }
  const note = readFileSync(go, 'utf8').trim()
  rmSync(join(dir, 'waiting'), { force: true })
  stepDebug.lines = []
  return /^(c|continue|ok|go|y|yes)?$/i.test(note) ? '' : note
}
