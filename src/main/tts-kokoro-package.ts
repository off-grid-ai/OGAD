import { resolveTransformersPackage } from './model-paths'

/** Kokoro's ONNX package on Hugging Face. */
export const KOKORO_ONNX_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX'

export type KokoroDtype = 'q8' | 'fp32' | 'fp16'

/** The precision each chip runs. Core ML runs the FP32 graph: its FP16 graph returned all-NaN audio
 *  for some sentences (10 of 10 runs of the same 317-character reply, 2026-10-15, Apple M5). */
export function kokoroDtype(device: string): KokoroDtype {
  if (device === 'cpu') return 'q8'
  return device === 'webgpu' || device === 'cuda' || device === 'coreml' ? 'fp32' : 'fp16'
}

const WEIGHTS: Readonly<Record<KokoroDtype, string>> = {
  fp32: 'model.onnx',
  q8: 'model_quantized.onnx',
  fp16: 'model_fp16.onnx'
}

/** The complete Kokoro package a chip would load, reusing FP32 before another precision; null when
 *  it would be downloaded first. */
export function kokoroPackage(
  device: string,
  roots?: string[]
): { path: string; dtype: KokoroDtype } | null {
  for (const dtype of [...new Set([kokoroDtype(device), 'fp32'] as const)]) {
    const found = resolveTransformersPackage(KOKORO_ONNX_ID, WEIGHTS[dtype], roots)
    if (found) return { path: found, dtype }
  }
  return null
}
