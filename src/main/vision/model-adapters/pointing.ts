// The one job of a pointing model: a picture and one thing to find in it, answered with one point. Every vision model
// reads the plain question. A family trained on its own action format names it on its adapter and is asked in that.
import type { Bounds, Point, VisionAction } from '../vision-action'
import { normalizedPoint } from './general-vision-tools'
import type {
  VisionModelAdapter,
  VisionPointing,
  VisionPointInput,
  VisionPolicyRequest,
  VisionPolicyResponse
} from './types'

const coordinate = { type: 'integer', minimum: 0, maximum: 1000 } as const
const POINT_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'point',
    strict: true,
    schema: {
      type: 'object',
      properties: { x: coordinate, y: coordinate },
      required: ['x', 'y'],
      additionalProperties: false
    }
  }
} as const

/** A point is about 20 tokens. The rest is room for a server that thinks first and cannot be told not to. */
const POINT_MAX_TOKENS = 512

function plainPoint(response: VisionPolicyResponse, bounds: Bounds): Point | null {
  try {
    return normalizedPoint(JSON.parse(response.content), bounds)
  } catch {
    return null
  }
}

/** The plain question, for every model without a format of its own. */
export const plainPointing: VisionPointing = {
  buildRequest({ screenshotDataUrl, target, bounds }) {
    return {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: [
                `Find this in the picture: ${target}`,
                'Give its centre as JSON with x and y. Both go from 0 to 1000, left to right and top to bottom.'
              ].join('\n')
            },
            { type: 'image_url', image_url: { url: screenshotDataUrl } }
          ]
        }
      ],
      maxAttempts: 2,
      maxTokens: POINT_MAX_TOKENS,
      responseFormat: POINT_RESPONSE_FORMAT,
      temperature: 0,
      disableThinking: true,
      validateResponse: (response) => plainPoint(response, bounds) !== null,
      responseValidationError: () => 'the answer was not one point with x and y from 0 to 1000'
    }
  },
  parse: plainPoint
}

function actionPoint(action: VisionAction): Point | null {
  switch (action.type) {
    case 'click':
    case 'double_click':
    case 'right_click':
    case 'middle_click':
    case 'triple_click':
    case 'mouse_move':
      return action.point
    case 'drag':
    case 'drag_to':
      return action.to
    default:
      return null
  }
}

/** Ask a family for the point in the action format it was trained on. */
export function pointingInOwnFormat(
  buildRequest: VisionModelAdapter['buildRequest'],
  parse: NonNullable<VisionModelAdapter['parsePolicyResponse']>,
  limits: Pick<VisionPolicyRequest, 'maxTokens'> = {}
): VisionPointing {
  return {
    buildRequest: (input: VisionPointInput) => ({
      ...buildRequest({
        goal: [
          'Locate one visible target. Return one coordinate-bearing pointer action at its center.',
          'Do not decide the action verb. Do not type, press keys, scroll, wait, or report completion.',
          `Target: ${input.target}`
        ].join('\n'),
        operatorEnvironment: input.operatorEnvironment,
        currentScreenshotDataUrl: input.screenshotDataUrl,
        coordinateFrame: { encoded: input.bounds, source: input.bounds },
        history: [],
        recentSteps: [],
        olderVisualFacts: []
      }),
      ...limits
    }),
    parse(response, bounds) {
      const decision = parse(response, bounds)
      return decision.kind === 'actions' && decision.actions.length === 1
        ? actionPoint(decision.actions[0]!)
        : null
    }
  }
}
