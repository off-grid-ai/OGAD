import { describe, expect, it } from 'vitest'
import {
  decodeTaskExecutionPlan,
  decodeTaskPhase,
  decodeTaskPhaseResume,
  countTaskTraceSteps,
  encodeTaskExecutionPlan,
  encodeTaskExecutionPlanProgress,
  encodeTaskPhase,
  encodeTaskPhaseResume,
  fallbackTaskExecutionPlan,
  normalizeTaskExecutionPlan,
  taskExecutionPlanProgress,
  taskPlanPrompt
} from '../task-execution-plan'

describe('task execution plan', () => {
  it.each(['web', 'computer'] as const)(
    'gives the %s planner the form of an answer and no content a plan could copy',
    (surface) => {
      const prompt = taskPlanPrompt('Click the Blue button.', undefined, surface)
      for (const field of ['phases', 'title', 'operation', 'kind', 'target', 'value']) {
        expect(prompt).toContain(`"${field}"`)
      }
      // A filled-in example is what small models copied into their plans.
      expect(prompt).not.toMatch(/\{\s*"phases"/)
    }
  )

  it('normalizes bounded user-visible phases and round-trips the trace marker', () => {
    const plan = normalizeTaskExecutionPlan({
      phases: [' Open booking.com ', 'Set the travel filters', 'Review matching stays']
    })
    expect(plan?.phases).toEqual([
      { id: 'phase-1', title: 'Open booking.com' },
      { id: 'phase-2', title: 'Set the travel filters' },
      { id: 'phase-3', title: 'Review matching stays' }
    ])
    expect(decodeTaskExecutionPlan(encodeTaskExecutionPlan(plan!))).toEqual(plan)
  })

  it('keeps one requested step one phase, so nothing is left to do after it', () => {
    const plan = normalizeTaskExecutionPlan({
      requested_steps: ['click the Green button in the window called Paint order'],
      phases: [
        { title: 'Open Paint order', operation: { kind: 'activate' } },
        { title: 'Click the Green button', operation: { kind: 'select', target: 'Green' } }
      ]
    })
    expect(plan?.phases).toEqual([
      { id: 'phase-1', title: 'click the Green button in the window called Paint order' }
    ])
  })

  it('keeps every phase when more than one step was requested, or none were listed', () => {
    const phases = ['Clear the search box', 'Type cats', 'Press Search']
    expect(normalizeTaskExecutionPlan({ requested_steps: phases, phases })?.phases).toHaveLength(3)
    expect(normalizeTaskExecutionPlan({ phases })?.phases).toHaveLength(3)
  })

  it('provides a stable fallback and validates phase markers', () => {
    expect(fallbackTaskExecutionPlan('booking.com').phases[0]?.title).toBe(
      'Complete the requested work in booking.com'
    )
    expect(decodeTaskPhase(encodeTaskPhase('phase-2'))).toBe('phase-2')
    expect(decodeTaskPhase('TASK PHASE · ../../secret')).toBeNull()
    expect(
      countTaskTraceSteps([
        encodeTaskExecutionPlan(fallbackTaskExecutionPlan('booking.com')),
        encodeTaskPhase('phase-1'),
        'opened booking.com'
      ])
    ).toBe(1)
  })

  it('preserves a sixteen-phase plan and restores progress through its final phase', () => {
    const plan = normalizeTaskExecutionPlan({
      phases: Array.from({ length: 16 }, (_, index) => ({
        title: `Set form field ${index + 1}`,
        operation: { kind: 'type', target: `Field ${index + 1}`, value: 'Example' }
      }))
    })!
    expect(plan.phases).toHaveLength(16)
    expect(decodeTaskExecutionPlan(encodeTaskExecutionPlan(plan))).toEqual(plan)
    expect(taskExecutionPlanProgress(encodeTaskExecutionPlanProgress(plan, 15))).toEqual({
      plan,
      activePhaseIndex: 15
    })
    expect(
      taskExecutionPlanProgress([
        ...encodeTaskExecutionPlanProgress(plan, 15),
        encodeTaskPhaseResume('phase-10')
      ])
    ).toEqual({ plan, activePhaseIndex: 9 })
    for (const id of ['phase-0', 'phase-01', 'phase-17']) {
      expect(decodeTaskPhase(encodeTaskPhase(id))).toBeNull()
      expect(decodeTaskPhaseResume(encodeTaskPhaseResume(id))).toBeNull()
    }
  })

  it('provides computer-use phases without web-only copy', () => {
    const plan = fallbackTaskExecutionPlan('Messages', 'computer')
    expect(plan.phases.map((phase) => phase.title)).toEqual([
      'Complete the requested work in Messages'
    ])
  })

  it('normalizes atomic operations and derives their completion evidence', () => {
    const plan = normalizeTaskExecutionPlan({
      phases: [
        { title: 'Clear search', operation: { kind: 'clear', target: ' Search ' } },
        { title: 'Type query', operation: { kind: 'type', value: ' off grid ' } },
        { title: 'Select result', operation: { kind: 'select', target: ' Result ' } },
        { title: 'Set volume', operation: { kind: 'set_value', value: ' 75 ' } },
        { title: 'Open URL', operation: { kind: 'navigate', value: ' https://example.com ' } },
        { title: 'Activate item', operation: { kind: 'activate', target: 'Save' } }
      ]
    })

    expect(plan?.phases.map((phase) => phase.completion)).toEqual([
      { kind: 'field_empty' },
      { kind: 'field_value', value: 'off grid' },
      { kind: 'selected_identity', value: 'Result' },
      { kind: 'visible_identity', value: '75' },
      { kind: 'visible_identity', value: 'https://example.com' },
      undefined
    ])
  })

  it('rejects malformed plans and restores forward-only phase progress', () => {
    expect(normalizeTaskExecutionPlan(null)).toBeNull()
    expect(normalizeTaskExecutionPlan({ phases: 'not an array' })).toBeNull()
    expect(normalizeTaskExecutionPlan({ phases: ['x', { title: '  ' }] })).toBeNull()
    expect(decodeTaskExecutionPlan('not a plan')).toBeNull()
    expect(decodeTaskExecutionPlan('TASK PLAN · {bad json')).toBeNull()

    const plan = normalizeTaskExecutionPlan({ phases: ['Open item', 'Edit item', 'Save item'] })!
    const steps = [
      ...encodeTaskExecutionPlanProgress(plan, 0),
      encodeTaskPhase('phase-3'),
      encodeTaskPhase('phase-2'),
      encodeTaskPhaseResume('phase-1')
    ]
    expect(decodeTaskPhaseResume(encodeTaskPhaseResume('phase-1'))).toBe('phase-1')
    expect(decodeTaskPhaseResume('TASK RESUME PHASE · invalid')).toBeNull()
    expect(taskExecutionPlanProgress(steps)).toEqual({ plan, activePhaseIndex: 0 })
    expect(taskExecutionPlanProgress(['ordinary action'])).toBeNull()
  })
})
