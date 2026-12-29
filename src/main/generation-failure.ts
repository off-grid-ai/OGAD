/**
 * Why a generation failed, as a fixed, coarse code the code that knows the reason sets where it
 * throws. Analytics reports only this code (analytics/properties.ts generationErrorCode); it never
 * reads the message, which can hold a prompt, a file name or a path.
 */
export type GenerationFailureCode =
  | 'out_of_memory'
  | 'model_missing'
  | 'engine_missing'
  | 'engine_start_failed'
  | 'engine_crashed'
  | 'engine_unavailable'
  | 'cancelled'
  | 'unsupported_device'
  | 'timeout'
  | 'context_exceeded'
  | 'rejected'
  | 'busy'

export class GenerationFailure extends Error {
  readonly code: GenerationFailureCode

  constructor(code: GenerationFailureCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'GenerationFailure'
    this.code = code
  }
}
