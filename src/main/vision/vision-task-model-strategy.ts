import { taskRolesView, type TaskRolesView } from '../../shared/task-roles-view'
import { llm } from '../llm'
import { getWebUseSettings } from '../web-use-settings'
import {
  DECIDER_2B,
  displayModelName,
  getActiveModel,
  resolveModelIdentity,
  type ModelIdentity
} from '../models-manager'
import type {
  ComputerUseActiveModel,
  ComputerUseActiveModelProjection,
  ComputerUseModelStrategy
} from '../../shared/computer-use-settings'
import { parseRemoteVisionModelId, remoteVisionModelId } from '../../shared/remote-vision-server'
import { withGrounder, selectedGrounderModelId } from './grounder-loader'
import {
  createHybridVisionGrounder,
  productionHybridReasoner,
  reviewVisualAction
} from './hybrid-vision-grounder'
import { matchVisionModelAdapter, resolveVisionModelAdapterForStrategy } from './model-adapters'
import {
  bonsaiVisionOperatorAdapter,
  generalVisionOperatorAdapter
} from './model-adapters/general-vision-operator'
import type {
  VisionModelAdapter,
  VisionModelArtifacts,
  VisionPolicyInput
} from './model-adapters/types'
import { createVisionGrounder } from './vision-policy-runner'
import { taskModelStrategy } from './task-strategy'
import { getActiveRemoteVisionServer, getRemoteVisionServerForModel } from './remote-vision-server'
import type { VisionGroundingInput, VisionGroundingResult } from './vision-agent'
import {
  currentRemoteScreenTaskSession,
  recordComputerUseMetric,
  recordComputerUseModelCall
} from '../actions/remote-screen-session'
import {
  decideWithDecisionModel,
  selectedDecisionModelId,
  withDecisionModel,
  withReasoningModel
} from '../accessibility/decision-model-loader'
import type { OptionDecision } from '../llm/option-decision'

export interface VisionTaskModelSession {
  adapter: VisionModelAdapter
  identity: ModelIdentity
  decide(input: VisionGroundingInput): Promise<VisionGroundingResult>
}

interface VisionModelSelection {
  adapter: VisionModelAdapter
  modelId: string
}

interface RemoteModelSelection {
  id: string
  model: string
}

export interface VisionTaskModelStrategyDependencies {
  strategy(): ComputerUseModelStrategy | Promise<ComputerUseModelStrategy>
  activeArtifacts(): VisionModelArtifacts | null
  activeRemote(): RemoteModelSelection | null
  selectedChatId(): string | null
  selectedSpecialistId(): string
  selectedDecisionId?(): string
  resolveIdentity(modelId: string): Promise<ModelIdentity>
  withSpecialist<T>(task: () => Promise<T>): Promise<{ result: T }>
  runReasoner: typeof productionHybridReasoner
  withDecision<T>(task: () => Promise<T>): Promise<T>
  withReasoning<T>(task: () => Promise<T>): Promise<T>
  decideOptions(
    context: string,
    question: string,
    options: readonly string[],
    signal?: AbortSignal
  ): Promise<OptionDecision>
}

const productionDependencies: VisionTaskModelStrategyDependencies = {
  strategy: () =>
    currentRemoteScreenTaskSession()?.modelStrategy ?? taskModelStrategy('computer_use'),
  activeArtifacts: () => llm.activeModelArtifacts(),
  activeRemote: () => {
    const session = currentRemoteScreenTaskSession()
    return session ? session.activeServer : getActiveRemoteVisionServer()
  },
  selectedChatId: getActiveModel,
  selectedSpecialistId: selectedGrounderModelId,
  selectedDecisionId: selectedDecisionModelId,
  resolveIdentity: resolveModelIdentity,
  withSpecialist: withGrounder,
  runReasoner: productionHybridReasoner,
  withDecision: withDecisionModel,
  withReasoning: withReasoningModel,
  decideOptions: decideWithDecisionModel
}

async function projectedModel(
  role: ComputerUseActiveModel['role'],
  modelId: string,
  remote: boolean,
  dependencies: VisionTaskModelStrategyDependencies
): Promise<ComputerUseActiveModel> {
  const identity = await dependencies.resolveIdentity(modelId)
  return { role, ...identity, remote }
}

/** Canonical read-only model-role projection for Active Models. */
export async function getComputerUseActiveModelProjection(
  dependencies: VisionTaskModelStrategyDependencies = productionDependencies
): Promise<ComputerUseActiveModelProjection> {
  const strategy = await dependencies.strategy()
  const remote = dependencies.activeRemote()
  const chatModelId = remote
    ? remoteVisionModelId(remote.id, remote.model)
    : dependencies.selectedChatId()
  const specialistModelId = dependencies.selectedSpecialistId()
  // A remote-vision id is remote by its own shape, even when its server is offline or has been
  // removed. Deriving remoteness only from a live server lookup made such a model read as a local
  // one that was "not downloaded" — the contradiction the Active Models cards used to show.
  const isRemoteId = (id: string): boolean => parseRemoteVisionModelId(id) != null
  const remoteSpecialist =
    Boolean(getRemoteVisionServerForModel(specialistModelId, 'grounding')) ||
    isRemoteId(specialistModelId)
  if (strategy === 'same_as_chat') {
    return {
      strategy,
      strategyLabel: 'Same as Chat',
      models: chatModelId
        ? [await projectedModel('reasoner', chatModelId, Boolean(remote), dependencies)]
        : []
    }
  }
  if (strategy === 'separate_specialist') {
    return {
      strategy,
      strategyLabel: 'Specialist',
      models: [
        await projectedModel(
          'grounding_specialist',
          specialistModelId,
          remoteSpecialist,
          dependencies
        )
      ]
    }
  }
  if (strategy === 'decision_plus_specialist') {
    const decisionModelId = dependencies.selectedDecisionId?.() ?? selectedDecisionModelId()
    const remoteDecision =
      Boolean(getRemoteVisionServerForModel(decisionModelId, 'decision')) ||
      isRemoteId(decisionModelId)
    const models: ComputerUseActiveModel[] = [
      await projectedModel('decision', decisionModelId, remoteDecision, dependencies)
    ]
    if (chatModelId) {
      models.push(await projectedModel('reasoner', chatModelId, Boolean(remote), dependencies))
    }
    models.push(
      await projectedModel(
        'grounding_specialist',
        specialistModelId,
        remoteSpecialist,
        dependencies
      )
    )
    return {
      strategy,
      strategyLabel: 'Decision + Reasoning + Specialist',
      models
    }
  }
  if (strategy === 'decision_plus_reasoning') {
    const decisionModelId = dependencies.selectedDecisionId?.() ?? selectedDecisionModelId()
    const remoteDecision =
      Boolean(getRemoteVisionServerForModel(decisionModelId, 'decision')) ||
      isRemoteId(decisionModelId)
    const models: ComputerUseActiveModel[] = [
      await projectedModel('decision', decisionModelId, remoteDecision, dependencies)
    ]
    if (chatModelId) {
      models.push(await projectedModel('reasoner', chatModelId, Boolean(remote), dependencies))
    }
    return { strategy, strategyLabel: 'Decision + Reasoning', models }
  }
  const models: ComputerUseActiveModel[] = []
  if (chatModelId) {
    models.push(await projectedModel('reasoner', chatModelId, Boolean(remote), dependencies))
  }
  models.push(
    await projectedModel('grounding_specialist', specialistModelId, remoteSpecialist, dependencies)
  )
  return { strategy, strategyLabel: 'Reasoning + Specialist', models }
}

/** Persist the complete strategy identity on a task before its first model
 * call. The task timeline then names every model that can take part in the
 * selected strategy, including runs that never enter visual fallback. */
export function activeModelProjectionIdentity(
  projection: ComputerUseActiveModelProjection
): ModelIdentity | undefined {
  if (projection.models.length === 0) return undefined
  return {
    modelId: projection.models.map((model) => model.modelId).join(' + '),
    modelName: projection.models.map((model) => model.modelName).join(' + ')
  }
}

/** Web Use has its own strategy settings but shares the installed model runtimes. */
export async function getWebUseActiveModelProjection(): Promise<ComputerUseActiveModelProjection> {
  const strategy =
    currentRemoteScreenTaskSession()?.modelStrategy ?? (await taskModelStrategy('web_use'))
  if (strategy === 'planner_actor_evaluator') {
    // The four contract models (planner, actor, evaluator, answer), named as configured.
    const { planner, actor, evaluator, answerer } = getWebUseSettings().agentModels
    const remote = (url: string): boolean => !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(url)
    const named = (
      endpoint: { model: string; baseUrl: string },
      role: 'planner' | 'actor' | 'evaluator' | 'answer'
    ): Omit<ComputerUseActiveModel, 'role'> => ({
      modelId: endpoint.model,
      modelName: displayModelName(endpoint.model) ?? endpoint.model,
      remote: remote(endpoint.baseUrl),
      agent: { role, endpoint: endpoint.baseUrl }
    })
    return {
      strategy,
      strategyLabel: 'Planner + Actor + Evaluator',
      models: [
        { role: 'reasoner', ...named(planner, 'planner') },
        { role: 'grounding_specialist', ...named(actor, 'actor') },
        { role: 'decision', ...named(evaluator, 'evaluator') },
        ...(answerer ? [{ role: 'reasoner' as const, ...named(answerer, 'answer') }] : [])
      ]
    }
  }
  return getComputerUseActiveModelProjection({
    ...productionDependencies,
    strategy: () => strategy,
    selectedDecisionId: () => getWebUseSettings().decisionModelId ?? DECIDER_2B.id
  })
}

/** Both tasks' model lineups and each model's roles, as every Models screen shows them. */
export async function getTaskRolesView(): Promise<TaskRolesView> {
  const [computerUse, webUse] = await Promise.all([
    getComputerUseActiveModelProjection(),
    getWebUseActiveModelProjection()
  ])
  return taskRolesView({ computerUse, webUse })
}

function activeChatSelection(
  dependencies: VisionTaskModelStrategyDependencies
): VisionModelSelection {
  const remote = dependencies.activeRemote()
  if (remote) {
    return {
      adapter: generalVisionOperatorAdapter,
      modelId: remoteVisionModelId(remote.id, remote.model)
    }
  }
  const artifacts = dependencies.activeArtifacts()
  if (!artifacts) {
    throw new Error('Load a Chat model with vision support before you start this task.')
  }
  return {
    adapter: resolveVisionModelAdapterForStrategy(artifacts, 'same_as_chat'),
    modelId: artifacts.id
  }
}

function activeSpecialistSelection(
  dependencies: VisionTaskModelStrategyDependencies
): VisionModelSelection {
  const modelId = dependencies.selectedSpecialistId()
  return { adapter: matchSpecialistVisionModelAdapter(modelId), modelId }
}

/** Match the selected specialist by its real model-family id, including remote inventory ids.
 * Remote GUI specialists keep their native action protocol; they are not generic Chat planners. */
export function matchSpecialistVisionModelAdapter(modelId: string): VisionModelAdapter {
  const familyId = parseRemoteVisionModelId(modelId)?.modelId ?? modelId
  return matchVisionModelAdapter({
    id: familyId,
    primaryFile: familyId,
    projectorFile: null,
    availableFiles: []
  })
}

async function directSession(
  environment: VisionPolicyInput['operatorEnvironment'],
  selection: VisionModelSelection,
  role: 'reasoningCalls' | 'groundingCalls',
  dependencies: VisionTaskModelStrategyDependencies
): Promise<VisionTaskModelSession> {
  const decide = createVisionGrounder(selection.adapter, environment)
  const identity = await dependencies.resolveIdentity(selection.modelId)
  return {
    adapter: selection.adapter,
    identity,
    decide: (input) => {
      recordComputerUseMetric(role)
      input.reportModelIdentity?.(identity)
      return decide(input)
    }
  }
}

async function hybridSession(
  environment: VisionPolicyInput['operatorEnvironment'],
  strategy: 'text_plus_specialist' | 'decision_plus_specialist',
  dependencies: VisionTaskModelStrategyDependencies
): Promise<VisionTaskModelSession> {
  const reasoner = activeChatSelection(dependencies)
  const specialist = activeSpecialistSelection(dependencies)
  const decisionModelId =
    strategy === 'decision_plus_specialist'
      ? (dependencies.selectedDecisionId?.() ?? selectedDecisionModelId())
      : null
  const [reasonerIdentity, specialistIdentity, decisionIdentity] = await Promise.all([
    dependencies.resolveIdentity(reasoner.modelId),
    dependencies.resolveIdentity(specialist.modelId),
    decisionModelId ? dependencies.resolveIdentity(decisionModelId) : Promise.resolve(null)
  ])
  const modelIdentities = [decisionIdentity, reasonerIdentity, specialistIdentity].filter(
    (identity): identity is ModelIdentity => identity !== null
  )
  return {
    adapter: specialist.adapter,
    identity: {
      modelId: modelIdentities.map((identity) => identity.modelId).join(' + '),
      modelName: modelIdentities.map((identity) => identity.modelName).join(' + ')
    },
    decide: createHybridVisionGrounder(environment, {
      runReasoner: async (...args) => {
        recordComputerUseMetric('reasoningCalls')
        const startedAt = Date.now()
        try {
          const response = await dependencies.runReasoner(...args)
          await recordComputerUseModelCall({
            role: 'reasoning',
            stage: 'vision_reasoning',
            rail: 'vision',
            model: reasonerIdentity.modelId,
            request: args[0],
            response,
            startedAt
          })
          return response
        } catch (error) {
          await recordComputerUseModelCall({
            role: 'reasoning',
            stage: 'vision_reasoning',
            rail: 'vision',
            model: reasonerIdentity.modelId,
            request: args[0],
            error,
            startedAt
          })
          throw error
        }
      },
      withSpecialist: (task) => {
        recordComputerUseMetric('groundingCalls')
        return dependencies.withSpecialist(task)
      },
      activeSpecialistAdapter: () => activeSpecialistSelection(dependencies).adapter,
      specialistModelId: () => specialistIdentity.modelId,
      reasonerIdentity,
      specialistIdentity,
      ...(decisionIdentity ? { decisionIdentity } : {}),
      reasonerProfile: () => {
        const artifacts = dependencies.activeRemote() ? null : dependencies.activeArtifacts()
        return artifacts && bonsaiVisionOperatorAdapter.matches(artifacts)
          ? 'bonsai-json'
          : 'default'
      },
      ...(strategy === 'decision_plus_specialist'
        ? {
            selectStructuredAction: dependencies.decideOptions,
            withReasoning: dependencies.withReasoning
          }
        : {})
    })
  }
}

/** Resolve one immutable model strategy session for a task. Web Use and
 * Computer Use use this same port; only their screen boundary differs. */
export async function withVisionTaskModelStrategy<T>(
  environment: VisionPolicyInput['operatorEnvironment'],
  task: (session: VisionTaskModelSession) => Promise<T>,
  dependencies: VisionTaskModelStrategyDependencies = productionDependencies,
  options: { specialistOnly?: boolean; reasonerOnly?: boolean } = {}
): Promise<T> {
  if (options.specialistOnly) {
    const { result } = await dependencies.withSpecialist(async () => {
      return task(
        await directSession(
          environment,
          activeSpecialistSelection(dependencies),
          'groundingCalls',
          dependencies
        )
      )
    })
    return result
  }
  if (options.reasonerOnly) {
    return task(
      await directSession(
        environment,
        activeChatSelection(dependencies),
        'reasoningCalls',
        dependencies
      )
    )
  }
  const strategy = await dependencies.strategy()
  if (strategy === 'text_plus_specialist') {
    return task(await hybridSession(environment, strategy, dependencies))
  }
  if (strategy === 'decision_plus_specialist') {
    const session = await hybridSession(environment, strategy, dependencies)
    return dependencies.withDecision(() => task(session))
  }
  if (strategy === 'same_as_chat') {
    return task(
      await directSession(
        environment,
        activeChatSelection(dependencies),
        'reasoningCalls',
        dependencies
      )
    )
  }
  if (strategy === 'decision_plus_reasoning') {
    const session = await directSession(
      environment,
      activeChatSelection(dependencies),
      'reasoningCalls',
      dependencies
    )
    return task({
      ...session,
      decide: async (input) => {
        const result = await session.decide(input)
        if (result.decision?.kind !== 'actions') return result
        // Acquire the decider only after the reasoner releases its model lease.
        return dependencies.withDecision(() =>
          reviewVisualAction(input, result, dependencies.decideOptions)
        )
      }
    })
  }
  const { result } = await dependencies.withSpecialist(async () => {
    return task(
      await directSession(
        environment,
        activeSpecialistSelection(dependencies),
        'groundingCalls',
        dependencies
      )
    )
  })
  return result
}
