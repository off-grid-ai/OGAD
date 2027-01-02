import type { ChatMessage } from '../../llm/chat-payload'
import type { Bounds, Point, VisionAction } from '../vision-action'
import type { VisionActionEffect, VisionSemanticElement } from '../vision-common-types'

export interface VisionModelArtifacts {
  id: string
  primaryFile: string
  projectorFile: string | null
  availableFiles: readonly string[]
}

export interface VisionPolicyHistoryStep {
  /** The record of this step. A model that writes its actions as text reads its own past from here. */
  response: string
  /** The deciding model's own answer, so its tool calls go back to it as tool calls. */
  turn?: VisionPolicyResponse
  actionText: string
  /** Separated reasoning from the assistant turn. Qwen agent runs require this
   * content to remain in the ordered trajectory instead of being discarded. */
  reasoning?: string
  /** Fresh-observation result for the action selected by this turn. */
  result?: string
  /** Recent visual state. Older steps keep text only after the image window collapses. */
  screenshotDataUrl?: string
}

export interface VisionContinuationCapsule {
  done: readonly string[]
  next: string
  remember: string
}

export interface VisionPolicyInput {
  goal: string
  /** The action surface changes which shortcuts are real controls. */
  operatorEnvironment?: 'desktop' | 'embedded_browser'
  currentScreenshotDataUrl: string
  history: readonly VisionPolicyHistoryStep[]
  recentSteps: readonly string[]
  olderVisualFacts: readonly string[]
  /** Small replacement state for continuity. It is advisory and never proves completion. */
  continuation?: VisionContinuationCapsule
  /** User-selected visual-history count, also used as the completed-outcome budget. */
  continuationCapacity?: number
  /** Explicit plan state. Do not force an adapter to recover it from free-form history. */
  currentMilestone?: string
  /** Actions that crossed the execution boundary without an error. */
  verifiedActions?: readonly string[]
  /** Observable effect of the last action. This does not imply milestone completion. */
  previousActionEffect?: VisionActionEffect
  /** The last action has crossed the execution boundary and must be accepted or
   * rejected from the fresh screen before another action can be selected. */
  pendingActionVerification?: boolean
  /** Visible state the reasoner expected the previous action to produce. */
  previousExpectedEffect?: string
  /** OS accessibility controls aligned to the current screenshot. */
  semanticElements?: readonly VisionSemanticElement[]
  /** Marker drawn into the current screenshot at the previous click position.
   * This lets the visual judge verify where the last action landed. */
  previousClickMarker?: { x: number; y: number }
  /** The image sent to the model and its encoded/capture geometry. Model
   * actions use the canonical 0-1000 normalized coordinate protocol and are
   * converted into encoded pixels before actuation. */
  coordinateFrame?: VisionPolicyCoordinateFrame
}

export interface VisionPolicyCoordinateFrame {
  encoded: Bounds
  source: Bounds
}

export type VisionPolicyMessage = ChatMessage

export interface VisionPolicyToolCall {
  id: string
  name: string
  arguments: string
}

export interface VisionPolicyResponse {
  content: string
  toolCalls: readonly VisionPolicyToolCall[]
}

export interface VisionPolicyRequest {
  messages: VisionPolicyMessage[]
  maxAttempts: number
  /** Per-decision output bound. A visual policy call owns one next action, not
   * an unbounded task-level reasoning transcript. */
  maxTokens?: number
  /** Optional structured-output grammar for specialist text protocols. */
  responseFormat?: unknown
  /** OpenAI-compatible native tools. General/remote operators use this path. */
  tools?: unknown[]
  toolChoice?: string
  /** The adapter reads the action out of the model's own words, so they must arrive untouched. */
  rawReply?: boolean
  temperature?: number
  topP?: number
  topK?: number
  minP?: number
  presencePenalty?: number
  repeatPenalty?: number
  /** Recommended model fields that the active inference transport cannot send. */
  unsupportedSamplingFields?: readonly string[]
  /** Keep bounded ordered reasoning turns for model families whose tool policy depends on them. */
  preserveThinking?: boolean
  /** Preserve the model's inline <think> protocol while explicitly enabling its template mode. */
  enableThinking?: boolean
  disableThinking?: boolean
  /** Ask llama.cpp to return reasoning separately from the final answer. */
  separateReasoning?: boolean
  /** Require a final answer outside the model's private reasoning channel. */
  requireFinalAnswer?: boolean
  /** Reject a malformed final answer so the request can use its normal retry budget. */
  validateResponse?(response: VisionPolicyResponse): boolean
  /** Explain which strict contract rule failed without exposing private reasoning. */
  responseValidationError?(response: VisionPolicyResponse): string | undefined
}

export type VisionPolicyDecision = (
  | {
      kind: 'actions'
      actionText: string
      actions: readonly VisionAction[]
      expectedEffect?: string
    }
  | { kind: 'phase_complete'; actionText: string; summary: string }
  | { kind: 'action_verified'; actionText: string; summary: string }
  | { kind: 'action_rejected'; actionText: string; summary: string }
  | { kind: 'wait'; actionText: string; durationMs: number }
  | { kind: 'done'; actionText: string; summary: string }
  | { kind: 'failed'; actionText: string; summary: string }
  | { kind: 'handoff'; actionText: string; reason: string }
  | {
      kind: 'rethink'
      actionText: string
      summary: string
      direction: 'aligned' | 'off_course'
    }
  | { kind: 'invalid'; actionText: string; error: string }
) & {
  /** Short, redacted explanation for user-visible task evidence. Never raw chain-of-thought. */
  decisionRationale?: string
  /** Bounded replacement state for the next decision. */
  continuation?: VisionContinuationCapsule
}

/** One thing to find in one picture. */
export interface VisionPointInput {
  screenshotDataUrl: string
  /** Size of that picture. The point comes back in its pixels. */
  bounds: Bounds
  target: string
  operatorEnvironment?: VisionPolicyInput['operatorEnvironment']
}

export interface VisionPointing {
  buildRequest(input: VisionPointInput): VisionPolicyRequest
  parse(response: VisionPolicyResponse, bounds: Bounds): Point | null
}

export interface VisionModelAdapter {
  readonly id: string
  readonly screenshotResizeFactor?: number
  /** Select the visual surface that Web Use sends to this model family.
   * Page-only capture keeps webpage coordinates in one frame. */
  readonly browserCaptureScope?: 'page' | 'surface'
  readonly requiresLoadCapabilityGate?: boolean
  matches(model: VisionModelArtifacts): boolean
  assertCapabilities(model: VisionModelArtifacts): void
  buildRequest(input: VisionPolicyInput): VisionPolicyRequest
  parseResponse(
    response: string,
    bounds: Bounds,
    coordinateFrame?: VisionPolicyCoordinateFrame
  ): VisionPolicyDecision
  /** How a family with its own trained format is asked for one point. Left out: the plain question (pointing.ts). */
  readonly pointing?: VisionPointing
  /** General and remote models route from native tool calls. Specialist text
   * protocols omit this hook and continue through parseResponse. */
  parsePolicyResponse?(
    response: VisionPolicyResponse,
    bounds: Bounds,
    coordinateFrame?: VisionPolicyCoordinateFrame
  ): VisionPolicyDecision
}
