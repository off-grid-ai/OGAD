import { WHEEL_STEP_PIXELS, type VisionAction } from '../vision-action'
import { visionKeysSupported } from '../vision-keys'
import { WEB_USE_CONTROL_INSTRUCTIONS } from '../../../shared/web-use-control'
import { assertUIMateModelCapabilities, UI_MATE_GGUF_REPOSITORIES } from './ui-mate/capabilities'
import {
  buildUIMateMessages,
  parseUIMateResponse,
  UI_MATE_GENERATION_CONFIG,
  type UIMateAction
} from './ui-mate/policy'
import type { VisionModelAdapter, VisionPolicyDecision } from './types'
import { formatContinuationCapsule } from './continuation-capsule'
import { pointingInOwnFormat } from './pointing'

const MAX_WAIT_MS = 30_000
const UI_MATE_TASK_CONTEXT_CHARS = 1_000

function boundedTaskContext(goal: string): string {
  const compact = goal.trim()
  return compact.length <= UI_MATE_TASK_CONTEXT_CHARS
    ? compact
    : `${compact.slice(0, UI_MATE_TASK_CONTEXT_CHARS - 1).trimEnd()}…`
}

/** UI-Mate commonly returns small signed wheel steps despite naming the field
 * `pixels`. Convert those native step values once at the model boundary so the
 * shared VisionAction carries a real pixel distance on every surface. */
function uiMateScrollPixels(amount: number): number {
  return Math.abs(amount) <= 10 ? amount * WHEEL_STEP_PIXELS : amount
}

type PointActionType =
  'click' | 'double_click' | 'right_click' | 'middle_click' | 'triple_click' | 'mouse_move'

/** UI-Mate verbs that map 1:1 onto a shared point action. */
const POINT_ACTION_TYPES: Partial<Record<UIMateAction['action'], PointActionType>> = {
  left_click: 'click',
  right_click: 'right_click',
  middle_click: 'middle_click',
  double_click: 'double_click',
  triple_click: 'triple_click',
  mouse_move: 'mouse_move'
}

function toVisionAction(action: UIMateAction): VisionAction | null {
  const pointType = POINT_ACTION_TYPES[action.action]
  if (pointType) {
    return action.coordinate
      ? { type: pointType, point: { x: action.coordinate[0], y: action.coordinate[1] } }
      : null
  }
  switch (action.action) {
    case 'drag':
      return action.coordinate
        ? { type: 'drag_to', to: { x: action.coordinate[0], y: action.coordinate[1] } }
        : null
    case 'type':
      return action.text === undefined ? null : { type: 'type', content: action.text }
    case 'hotkey':
      return action.keys && visionKeysSupported(action.keys)
        ? { type: 'hotkey', keys: action.keys.join(' ') }
        : null
    case 'press':
      return action.keys && visionKeysSupported(action.keys)
        ? { type: 'press', keys: action.keys }
        : null
    case 'key_down':
      return action.keys && visionKeysSupported(action.keys)
        ? { type: 'key_down', keys: action.keys }
        : null
    case 'key_up':
      return action.keys && visionKeysSupported(action.keys)
        ? { type: 'key_up', keys: action.keys }
        : null
    case 'scroll':
      return action.pixels === undefined
        ? null
        : {
            type: 'scroll_by',
            axis: action.direction ?? 'vertical',
            amount: uiMateScrollPixels(action.pixels)
          }
    default:
      return null
  }
}

function policyInstruction(input: Parameters<VisionModelAdapter['buildRequest']>[0]): string {
  const activeInstruction = input.currentMilestone
    ? [
        `Only active instruction: ${input.currentMilestone}`,
        'If this result is already visible, return subtask_complete now. Do not perform any action for a later milestone.',
        `Bounded task context for constraints only: ${boundedTaskContext(input.goal)}`
      ].join('\n')
    : input.goal
  return [
    activeInstruction,
    input.operatorEnvironment === 'embedded_browser'
      ? [
          'Coordinate frame:',
          '- The screenshot is the exact web page viewport. It does not include a browser address bar, tab strip, title bar, sidebar, or app chrome.',
          '- Return x and y from 0 to 999 over this exact screenshot: (0, 0) is its top-left pixel and (999, 999) is its bottom-right pixel.',
          '- Do not add an offset for browser controls or screen padding.',
          ...WEB_USE_CONTROL_INSTRUCTIONS.map((instruction) => `- ${instruction}`)
        ].join('\n')
      : [
          'Coordinate frame:',
          '- The screenshot is the exact current display frame.',
          '- Return x and y from 0 to 999 over this exact screenshot: (0, 0) is its top-left pixel and (999, 999) is its bottom-right pixel.',
          '- Do not add an offset for window borders, screen padding, or controls outside the screenshot.'
        ].join('\n'),
    input.currentMilestone
      ? `Current execution plan and verified progress:\nCurrent milestone: ${input.currentMilestone}`
      : '',
    formatContinuationCapsule(input.continuation),
    input.recentSteps.length
      ? `Recent verified task events:\n${input.recentSteps.slice(-4).join('\n')}`
      : ''
  ]
    .filter(Boolean)
    .join('\n\n')
}

function uiMateDecision(
  response: string,
  bounds: Parameters<VisionModelAdapter['parseResponse']>[1]
): VisionPolicyDecision {
  const parsed = parseUIMateResponse(response, bounds)
  const rationale = parsed.decisionRationale
  if (parsed.error) {
    return {
      kind: 'invalid',
      actionText: parsed.actionText,
      error: parsed.error,
      decisionRationale: rationale
    }
  }
  const milestone = parsed.actions.find((action) => action.action === 'subtask_complete')
  if (milestone) {
    return {
      kind: 'phase_complete',
      actionText: parsed.actionText,
      summary: parsed.actionText || 'The current milestone is complete.',
      decisionRationale: rationale
    }
  }
  if (parsed.control === 'WAIT') {
    const seconds = parsed.actions[0]?.time ?? 0
    return {
      kind: 'wait',
      actionText: parsed.actionText,
      durationMs: Math.min(MAX_WAIT_MS, Math.max(0, seconds * 1_000)),
      decisionRationale: rationale
    }
  }
  if (parsed.control === 'USER') {
    const reason = parsed.actions[0]?.text || parsed.actionText
    return { kind: 'handoff', actionText: parsed.actionText, reason, decisionRationale: rationale }
  }
  if (parsed.control === 'DONE') {
    return {
      kind: 'done',
      actionText: parsed.actionText,
      summary: parsed.actionText || 'done',
      decisionRationale: rationale
    }
  }
  if (parsed.control === 'FAIL') {
    return {
      kind: 'failed',
      actionText: parsed.actionText,
      summary: parsed.actionText || 'UI-Mate stopped the task.',
      decisionRationale: rationale
    }
  }
  const firstAction = parsed.actions[0] ? toVisionAction(parsed.actions[0]) : null
  if (!firstAction) {
    return {
      kind: 'invalid',
      actionText: parsed.actionText,
      error: 'UI-Mate returned an action that the live-screen actuator does not support.',
      decisionRationale: rationale
    }
  }
  const secondAction = parsed.actions[1] ? toVisionAction(parsed.actions[1]) : null
  const actions =
    parsed.actions.length === 2 &&
    firstAction.type === 'mouse_move' &&
    (secondAction?.type === 'scroll_by' || secondAction?.type === 'drag_to')
      ? [firstAction, secondAction]
      : [firstAction]
  return {
    kind: 'actions',
    actionText: parsed.actionText,
    actions,
    decisionRationale: rationale
  }
}

function buildUiMateRequest(
  input: Parameters<VisionModelAdapter['buildRequest']>[0]
): ReturnType<VisionModelAdapter['buildRequest']> {
  return {
    messages: buildUIMateMessages({
      instruction: policyInstruction(input),
      currentScreenshotDataUrl: input.currentScreenshotDataUrl,
      history: input.history
    }),
    maxAttempts: 2,
    rawReply: true,
    maxTokens: UI_MATE_GENERATION_CONFIG.maxTokens,
    temperature: UI_MATE_GENERATION_CONFIG.temperature,
    topP: UI_MATE_GENERATION_CONFIG.topP
  }
}

/** UI-Mate remains on its native XML computer_use protocol. */
export const uiMateAdapter: VisionModelAdapter = {
  id: 'ui-mate',
  screenshotResizeFactor: 32,
  browserCaptureScope: 'page',
  requiresLoadCapabilityGate: true,
  matches(model) {
    return (
      UI_MATE_GGUF_REPOSITORIES.some(
        (repository) => model.id.toLowerCase() === repository.toLowerCase()
      ) || /ui[-_ ]?mate/i.test(`${model.id} ${model.primaryFile}`)
    )
  },
  assertCapabilities(model) {
    assertUIMateModelCapabilities({
      repositoryId: model.id,
      primaryFile: model.primaryFile,
      projectorFile: model.projectorFile,
      availableFiles: model.availableFiles
    })
  },
  buildRequest: buildUiMateRequest,
  pointing: pointingInOwnFormat(buildUiMateRequest, ({ content }, bounds) =>
    uiMateDecision(content, bounds)
  ),
  parseResponse: uiMateDecision
}
