// What the Models screens show about task models: for each task, the task models that run together
// (decision model, grounding specialist) and the role each plays, and for each model, the roles it
// holds. The reasoner is the Text model and is shown with the Text models, not here. Built once from the task projections
// (the same ones a task records), and sent as is to every screen: the desktop's and a paired
// browser's. Pure.

import type {
  ComputerUseActiveModel,
  ComputerUseActiveModelProjection
} from './computer-use-settings'

type Role = ComputerUseActiveModel['role']

/** What each role does, said the same everywhere. */
const TASK_ROLE_LABELS: Record<Role, { label: string; does: string }> = {
  reasoner: { label: 'Reasoner', does: 'Plans the steps and writes text' },
  decision: { label: 'Decision model', does: 'Picks each next action' },
  grounding_specialist: { label: 'Grounding specialist', does: 'Finds what to click on screen' }
}

type AgentRole = NonNullable<ComputerUseActiveModel['agent']>['role']

/** Web Use's planner_actor_evaluator models: each is its own server, named by the role it plays. */
const AGENT_ROLE_LABELS: Record<AgentRole, { label: string; does: string }> = {
  planner: { label: 'Planner', does: 'Breaks the task into steps' },
  actor: { label: 'Actor', does: 'Clicks and types on the page' },
  evaluator: { label: 'Evaluator', does: 'Checks that each step worked' },
  answer: { label: 'Answer writer', does: 'Writes the final answer' }
}

export interface TaskRoleSlot {
  readonly role: Role
  readonly label: string
  readonly does: string
  readonly modelId: string
  readonly modelName: string
  readonly remote: boolean
  /** Set for a model served by its own endpoint (planner_actor_evaluator): screens show this
   *  server instead of a catalog picker, a download or an unload. */
  readonly endpoint?: string
}

interface TaskLineup {
  readonly task: 'computer_use' | 'web_use'
  readonly taskLabel: string
  readonly strategyLabel: string
  readonly slots: readonly TaskRoleSlot[]
}

export interface TaskRolesView {
  readonly tasks: readonly TaskLineup[]
  /** Per model id, what it does in the tasks: "Grounding specialist · Web Use and Computer Use". */
  readonly badges: Readonly<Record<string, string>>
}

const TASK_LABELS = { computer_use: 'Computer Use', web_use: 'Web Use' } as const

export function taskRolesView(projections: {
  readonly computerUse: ComputerUseActiveModelProjection
  readonly webUse: ComputerUseActiveModelProjection
}): TaskRolesView {
  const tasks: TaskLineup[] = (
    [
      ['web_use', projections.webUse],
      ['computer_use', projections.computerUse]
    ] as const
  ).map(([task, projection]) => ({
    task,
    taskLabel: TASK_LABELS[task],
    strategyLabel: projection.strategyLabel,
    // The reasoner is the Text model, shown with the Text models: lineups name only task models.
    // A planner_actor_evaluator planner is its own server, not the Text model, so it stays.
    slots: projection.models
      .filter((model) => model.agent || model.role !== 'reasoner')
      .map((model) => ({
        role: model.role,
        ...(model.agent ? AGENT_ROLE_LABELS[model.agent.role] : TASK_ROLE_LABELS[model.role]),
        modelId: model.modelId,
        modelName: model.modelName,
        remote: model.remote,
        ...(model.agent ? { endpoint: model.agent.endpoint } : {})
      }))
  }))
  // role label -> tasks, per model, in the order roles first appear.
  const held = new Map<string, Map<string, string[]>>()
  for (const lineup of tasks) {
    for (const slot of lineup.slots) {
      const roles = held.get(slot.modelId) ?? new Map<string, string[]>()
      roles.set(slot.label, [...(roles.get(slot.label) ?? []), lineup.taskLabel])
      held.set(slot.modelId, roles)
    }
  }
  const badges: Record<string, string> = {}
  for (const [modelId, roles] of held) {
    badges[modelId] = [...roles]
      .map(([label, inTasks]) => `${label} · ${inTasks.join(' and ')}`)
      .join(' / ')
  }
  return { tasks, badges }
}
