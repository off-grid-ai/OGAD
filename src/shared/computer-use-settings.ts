export type ComputerUseContext = 'auto' | '16k' | '32k'
export type ComputerUseScreenshotSize = 'compact' | 'balanced' | 'large'
export type ComputerUseScreenshotQuality = 'efficient' | 'balanced' | 'detailed'
export type ComputerUseCheckpointInterval = 8 | 9 | 10
export type ComputerUseVisualHistoryFrames = 0 | 1 | 2 | 5 | 10
export type ComputerUseRail = 'ax' | 'vision'
export type ComputerUseModelStrategy =
  | 'same_as_chat'
  | 'separate_specialist'
  | 'text_plus_specialist'
  | 'decision_plus_specialist'
  | 'decision_plus_reasoning'
  /** Web Use only: trained planner, actor and evaluator models (docs/MODEL_CONTRACT.md). Their
   *  endpoints are in WebUseSettings.agentModels, not the task model roles. */
  | 'planner_actor_evaluator'

/** The task models a strategy runs besides Chat. Every place that shows or runs a strategy's
 *  models reads this, so the Models screens, Tasks and a task's run name the same ones. */
export type TaskModelRole = 'decision' | 'grounding'

export function strategyTaskRoles(strategy: ComputerUseModelStrategy): readonly TaskModelRole[] {
  switch (strategy) {
    case 'same_as_chat':
    case 'planner_actor_evaluator':
      return []
    case 'decision_plus_reasoning':
      return ['decision']
    case 'decision_plus_specialist':
      return ['decision', 'grounding']
    case 'separate_specialist':
    case 'text_plus_specialist':
      return ['grounding']
  }
}

/** How the same task runs when no pointing model is installed: Chat finds the target itself. */
export function strategyWithoutGrounding(
  strategy: ComputerUseModelStrategy
): ComputerUseModelStrategy {
  if (!strategyTaskRoles(strategy).includes('grounding')) return strategy
  return strategyTaskRoles(strategy).includes('decision')
    ? 'decision_plus_reasoning'
    : 'same_as_chat'
}

export interface ComputerUseSettings {
  modelStrategy: ComputerUseModelStrategy
  groundingModelId: string | null
  decisionModelId: string | null
  showPictureInPicture: boolean
  context: ComputerUseContext
  screenshotSize: ComputerUseScreenshotSize
  screenshotQuality: ComputerUseScreenshotQuality
  checkpointInterval: ComputerUseCheckpointInterval
  visualHistoryFrames: ComputerUseVisualHistoryFrames
  retrieveOlderVisuals: boolean
  enabledRails: ComputerUseRail[]
}

export interface ComputerUseActiveModel {
  role: 'reasoner' | 'decision' | 'grounding_specialist'
  modelId: string
  modelName: string
  remote: boolean
  /** Web Use's planner_actor_evaluator strategy: the contract role this model plays and the
   *  server that answers for it. These models are served by their own endpoints, not picked
   *  from the catalog, so screens name the role and the server instead of offering a picker. */
  agent?: { role: 'planner' | 'actor' | 'evaluator' | 'answer'; endpoint: string }
}

/** Read-only Active Models projection. Strategy and role composition are
 * resolved in main; the renderer never becomes a second selection owner. */
export interface ComputerUseActiveModelProjection {
  strategy: ComputerUseModelStrategy
  strategyLabel: string
  models: ComputerUseActiveModel[]
}

export const COMPUTER_USE_SETTINGS_KEY = 'computerUseSettings'

export const DEFAULT_COMPUTER_USE_SETTINGS: Readonly<ComputerUseSettings> = {
  modelStrategy: 'text_plus_specialist',
  groundingModelId: null,
  decisionModelId: null,
  showPictureInPicture: false,
  context: 'auto',
  // 1440px keeps a screenshot above the 1024 image tokens Qwen-VL grounding needs while
  // reading in about half the time of 1920px (~2,300 tokens) on Apple Silicon.
  screenshotSize: 'balanced',
  screenshotQuality: 'balanced',
  checkpointInterval: 8,
  visualHistoryFrames: 1,
  retrieveOlderVisuals: false,
  enabledRails: ['vision']
}

const CONTEXT_TOKENS: Record<Exclude<ComputerUseContext, 'auto'>, number> = {
  '16k': 16_384,
  '32k': 32_768
}

export const SCREENSHOT_MAX_EDGE: Record<ComputerUseScreenshotSize, number> = {
  compact: 1_024,
  balanced: 1_440,
  large: 1_920
}

/** The sharp resize kernel for each screenshot quality. */
export const SCREENSHOT_RESIZE_KERNEL: Record<
  ComputerUseScreenshotQuality,
  'nearest' | 'cubic' | 'lanczos3'
> = {
  efficient: 'nearest',
  balanced: 'cubic',
  detailed: 'lanczos3'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function normalizeComputerUseSettings(value: unknown): ComputerUseSettings {
  const input = isRecord(value) ? value : {}
  const context =
    input.context === '16k' || input.context === '32k' || input.context === 'auto'
      ? input.context
      : DEFAULT_COMPUTER_USE_SETTINGS.context
  const screenshotSize =
    input.screenshotSize === 'compact' ||
    input.screenshotSize === 'balanced' ||
    input.screenshotSize === 'large'
      ? input.screenshotSize
      : DEFAULT_COMPUTER_USE_SETTINGS.screenshotSize
  const screenshotQuality =
    input.screenshotQuality === 'efficient' ||
    input.screenshotQuality === 'balanced' ||
    input.screenshotQuality === 'detailed'
      ? input.screenshotQuality
      : DEFAULT_COMPUTER_USE_SETTINGS.screenshotQuality
  const checkpoint =
    typeof input.checkpointInterval === 'number'
      ? Math.max(8, Math.min(10, Math.round(input.checkpointInterval)))
      : DEFAULT_COMPUTER_USE_SETTINGS.checkpointInterval
  const visualHistoryFrames =
    input.visualHistoryFrames === 0 ||
    input.visualHistoryFrames === 1 ||
    input.visualHistoryFrames === 2 ||
    input.visualHistoryFrames === 5 ||
    input.visualHistoryFrames === 10
      ? input.visualHistoryFrames
      : DEFAULT_COMPUTER_USE_SETTINGS.visualHistoryFrames
  const enabledRails = (['ax', 'vision'] as const).filter(
    (rail) => Array.isArray(input.enabledRails) && input.enabledRails.includes(rail)
  )

  return {
    modelStrategy:
      input.modelStrategy === 'same_as_chat' ||
      input.modelStrategy === 'separate_specialist' ||
      input.modelStrategy === 'text_plus_specialist' ||
      input.modelStrategy === 'decision_plus_specialist' ||
      input.modelStrategy === 'decision_plus_reasoning'
        ? input.modelStrategy
        : DEFAULT_COMPUTER_USE_SETTINGS.modelStrategy,
    groundingModelId:
      typeof input.groundingModelId === 'string' && input.groundingModelId.length > 0
        ? input.groundingModelId
        : null,
    decisionModelId:
      typeof input.decisionModelId === 'string' && input.decisionModelId.length > 0
        ? input.decisionModelId
        : null,
    showPictureInPicture: input.showPictureInPicture === true,
    context,
    screenshotSize,
    screenshotQuality,
    checkpointInterval: checkpoint as ComputerUseCheckpointInterval,
    visualHistoryFrames,
    retrieveOlderVisuals: false,
    enabledRails:
      enabledRails.length > 0 ? enabledRails : [...DEFAULT_COMPUTER_USE_SETTINGS.enabledRails]
  }
}

/** The model process owns the real context ceiling. Computer Use can ask for less,
 * never more. Auto uses that current effective ceiling. */
export function resolveComputerUseContextTokens(
  context: ComputerUseContext,
  effectiveContextTokens: number
): number {
  const safeEffective =
    Number.isFinite(effectiveContextTokens) && effectiveContextTokens >= 2_048
      ? Math.floor(effectiveContextTokens)
      : 2_048
  const requested = context === 'auto' ? safeEffective : CONTEXT_TOKENS[context]
  return Math.min(requested, safeEffective)
}

/** Keep most of the selected context available for the current screenshot,
 * instructions, and response. Only the bounded action ledger uses this share. */
export function computerUseHistoryTokenBudget(contextTokens: number): number {
  const safe = Number.isFinite(contextTokens) ? Math.max(2_048, Math.floor(contextTokens)) : 2_048
  return Math.max(512, Math.floor(safe / 4))
}

/** Approximate prompt-token budget without a tokenizer dependency. Always keep the
 * newest entries and never split one entry. */
export function tailWithinTokenBudget(lines: readonly string[], tokenBudget: number): string[] {
  const charBudget = Math.max(0, Math.floor(tokenBudget)) * 4
  const kept: string[] = []
  let used = 0
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (line === undefined) continue
    const cost = line.length + 1
    if (used + cost > charBudget) break
    kept.unshift(line)
    used += cost
  }
  return kept
}
