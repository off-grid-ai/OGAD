// A model compiled ahead of time for one Snapdragon's NPU (Qualcomm AI Hub, precompiled QNN ONNX): a
// single EPContext node over a context binary, fixed [1, 256] int32 inputs, run entirely on the NPU.
// The stock graph cannot: the QNN plugin has no Erf, the GELU of every BERT layer, so each layer splits
// back to the CPU; AI Hub's compiler rewrites it into operations the NPU runs.

import type { InferenceSession, Tensor } from 'onnxruntime-node'
import { qnnSessionOptions } from './onnx-qnn'

/** One input as a tokenizer gives it: its values and shape. */
export interface TokenInput {
  data: ArrayLike<number | bigint>
  dims: readonly number[]
}

export interface QnnContextModel {
  /** The model's first output for one input, each input fed as int32 under the model's own names. */
  run(inputs: Record<string, TokenInput>): Promise<{ data: Float32Array; dims: number[] }>
  dispose(): Promise<void>
}

/** Opens a compiled NPU model with the QNN plugin; fails rather than move any of it to the CPU. */
export async function loadQnnContext(file: string, plugin: string): Promise<QnnContextModel> {
  const ort = await import('onnxruntime-node')
  const session: InferenceSession = await ort.InferenceSession.create(
    file,
    qnnSessionOptions(plugin) as InferenceSession.SessionOptions
  )
  return {
    async run(inputs) {
      const feeds: Record<string, Tensor> = {}
      for (const name of session.inputNames) {
        const input = inputs[name]
        if (!input) throw new Error(`The NPU model takes ${name}, and the tokenizer gave none.`)
        feeds[name] = new ort.Tensor('int32', Int32Array.from(input.data, Number), [...input.dims])
      }
      const output = (await session.run(feeds))[session.outputNames[0] ?? '']
      if (!output) throw new Error('The NPU model gave no output.')
      return { data: output.data as Float32Array, dims: [...output.dims] }
    },
    dispose: () => session.release()
  }
}
