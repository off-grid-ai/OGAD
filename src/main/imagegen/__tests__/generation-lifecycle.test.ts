import { describe, expect, it } from 'vitest'
import { IMAGE_CANCELLED_MESSAGE, ImageGenerationLifecycle } from '../generation-lifecycle'

describe('ImageGenerationLifecycle', () => {
  it('says it was cancelled at the next check after Stop', () => {
    const lifecycle = new ImageGenerationLifecycle()
    lifecycle.start()
    lifecycle.throwIfCancelled()

    expect(lifecycle.cancel()).toBe(true)
    expect(() => lifecycle.throwIfCancelled()).toThrow(IMAGE_CANCELLED_MESSAGE)
    expect(lifecycle.isCancelled()).toBe(true)
  })

  it('rejects overlapping generations and returns to idle after finish', () => {
    const lifecycle = new ImageGenerationLifecycle()
    expect(lifecycle.cancel()).toBe(false)
    lifecycle.start()
    expect(() => lifecycle.start()).toThrow('An image is already generating')
    lifecycle.finish()
    expect(lifecycle.isRunning()).toBe(false)
  })
})
