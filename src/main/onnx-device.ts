import type { DeviceType } from '@huggingface/transformers'

export interface LoadedOnnxRuntime<T, D extends string = DeviceType> {
  runtime: T
  device: D
  fallbackReason?: string
}

/** `D`: the device names the caller loads by (Transformers.js devices, or ours with 'qnn' for the NPU). */
export async function loadWithOnnxFallback<T, D extends string = DeviceType>(
  load: (device: D) => Promise<T>,
  candidates: D[]
): Promise<LoadedOnnxRuntime<T, D>> {
  const failures: string[] = []
  for (const device of candidates) {
    try {
      const runtime = await load(device)
      console.log(`[ONNX] selected provider=${device}`)
      return {
        runtime,
        device,
        ...(failures.length ? { fallbackReason: failures.join('; ') } : {})
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failures.push(`${device}: ${message}`)
      console.warn(`[ONNX] provider ${device} failed; trying next provider: ${message}`)
    }
  }
  throw new Error(`No ONNX Runtime provider could start. ${failures.join(' | ')}`)
}
