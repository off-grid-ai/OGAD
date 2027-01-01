import { offeredTools, readToolRequests } from 'ogai-e'
import {
  buildCanonicalVisionOperatorRequest,
  generalVisionPolicyFailure
} from './general-vision-operator'
import {
  GENERAL_VISION_TOOLS,
  parseGeneralVisionToolResponse,
  VERIFY_ACTION_TOOLS
} from './general-vision-tools'
import type { VisionModelAdapter, VisionPolicyResponse, VisionPolicyToolCall } from './types'

const HOLO_TOOLS = offeredTools({ tools: [...GENERAL_VISION_TOOLS, ...VERIFY_ACTION_TOOLS] })

/** The one call Holo 3.1 wrote as text, when the server does not project it. A half-written one is no call: it would act
 *  on the screen. */
export function parseHoloToolCall(content: string): VisionPolicyToolCall | null {
  const { calls } = readToolRequests(content, HOLO_TOOLS, true)
  const [call] = calls
  return call && calls.length === 1 ? { id: 'holo-3.1-call', ...call } : null
}

function normalizedHoloResponse(response: VisionPolicyResponse): VisionPolicyResponse {
  if (response.toolCalls.length > 0) return response
  const call = parseHoloToolCall(response.content)
  return call ? { content: response.content, toolCalls: [call] } : response
}

export const holo31Adapter: VisionModelAdapter = {
  id: 'holo-3.1',
  requiresLoadCapabilityGate: true,
  matches(model) {
    return /holo[-_ ]?3\.1/i.test(`${model.id} ${model.primaryFile}`)
  },
  assertCapabilities(model) {
    if (!model.projectorFile || !model.availableFiles.includes(model.projectorFile)) {
      throw new Error('The selected Holo 3.1 model has no installed vision projector.')
    }
  },
  buildRequest(input) {
    const request = buildCanonicalVisionOperatorRequest(input)
    const encoded = input.coordinateFrame?.encoded
    return {
      ...request,
      validateResponse: (response) =>
        encoded ? holo31PolicyFailure(response, encoded) === undefined : false,
      responseValidationError: (response) =>
        encoded ? holo31PolicyFailure(response, encoded) : 'screenshot bounds were missing'
    }
  },
  parseResponse(content, bounds) {
    return parseGeneralVisionToolResponse(
      normalizedHoloResponse({ content, toolCalls: [] }),
      bounds
    )
  },
  parsePolicyResponse(response, bounds) {
    return parseGeneralVisionToolResponse(normalizedHoloResponse(response), bounds)
  }
}

function holo31PolicyFailure(
  response: VisionPolicyResponse,
  bounds: Parameters<typeof generalVisionPolicyFailure>[1]
): string | undefined {
  return generalVisionPolicyFailure(normalizedHoloResponse(response), bounds)
}
