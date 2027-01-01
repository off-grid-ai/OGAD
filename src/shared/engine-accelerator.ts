// The chip a chat model runs on, as the GPU layers setting names it.

export type EngineAccelerator = 'Metal' | 'CUDA' | 'Vulkan' | 'Intel NPU' | 'CPU'

/**
 * The hint under the GPU-layers slider. The CPU case gets its own sentence: the slider
 * moves nothing there, and a user who has fallen back deserves to know why.
 */
export function gpuLayersHint(accelerator: EngineAccelerator | null): string {
  if (accelerator === 'CPU') {
    return 'This engine runs on the CPU, so this setting changes nothing.'
  }
  const api = accelerator ? ` (${accelerator})` : ''
  return `Auto places as many layers on the GPU${api} as fit. Set a number only to cap GPU memory.`
}
