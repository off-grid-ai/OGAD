// An fp16-safe copy of a model for the NPU. Hugging Face BERT-style exports mask attention with float32's
// lowest value (-3.4e38). The NPU runs in fp16, where that value is -inf, and 0 * -inf is NaN for every
// real token: every input then gets the same score. -1e4 masks just as well and is finite in fp16 (the
// value Hugging Face's own fp16 path uses); answers on the CPU are unchanged. The same rule as
// shared/scripts/npu/fp16_safe_onnx.py, read and written with onnx-proto.

import fs from 'node:fs'
import path from 'node:path'
import { onnx } from 'onnx-proto'

const FP16_LOWEST = -65504
const MASK_VALUE = -1e4
const FLOAT = 1
const DOUBLE = 11

/** The NPU's copy of a model folder's full-precision weights, beside them. */
export const NPU_MODEL_FILE = 'model_npu'

function* graphs(graph: onnx.IGraphProto | null | undefined): Generator<onnx.IGraphProto> {
  if (!graph) return
  yield graph
  for (const node of graph.node ?? []) {
    for (const attribute of node.attribute ?? []) {
      if (attribute.g) yield* graphs(attribute.g)
      for (const sub of attribute.graphs ?? []) yield* graphs(sub)
    }
  }
}

function* tensors(model: onnx.IModelProto): Generator<onnx.ITensorProto> {
  for (const graph of graphs(model.graph)) {
    yield* graph.initializer ?? []
    for (const node of graph.node ?? []) {
      if (node.opType !== 'Constant') continue
      for (const attribute of node.attribute ?? [])
        if (attribute.name === 'value' && attribute.t) yield attribute.t
    }
  }
}

/** Counts the values below -65504 in one float tensor, and with `fix` sets each to -1e4 in place. */
function unsafeValues(tensor: onnx.ITensorProto, fix: boolean): number {
  const wide = tensor.dataType === DOUBLE
  if (tensor.dataType !== FLOAT && !wide) return 0
  let changed = 0
  const raw = tensor.rawData
  if (raw && raw.length) {
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    const size = wide ? 8 : 4
    for (let at = 0; at + size <= raw.byteLength; at += size) {
      const value = wide ? view.getFloat64(at, true) : view.getFloat32(at, true)
      if (value < FP16_LOWEST) {
        if (fix && wide) view.setFloat64(at, MASK_VALUE, true)
        else if (fix) view.setFloat32(at, MASK_VALUE, true)
        changed++
      }
    }
    return changed
  }
  const values = wide ? tensor.doubleData : tensor.floatData
  values?.forEach((value, i) => {
    if (value < FP16_LOWEST) {
      if (fix) values[i] = MASK_VALUE
      changed++
    }
  })
  return changed
}

/** Clamps a decoded model in place: how many tensors changed. */
export function clampFp16Unsafe(model: onnx.IModelProto): number {
  let changed = 0
  for (const tensor of tensors(model)) if (unsafeValues(tensor, true) > 0) changed++
  return changed
}

/** True when any float in the model is below the lowest fp16 number (the check after clamping). */
export function hasFp16Unsafe(model: onnx.IModelProto): boolean {
  for (const tensor of tensors(model)) if (unsafeValues(tensor, false) > 0) return true
  return false
}

/**
 * The folder's onnx/model_npu.onnx, made once from onnx/model.onnx (and again when that file is newer).
 * Throws when the full-precision file is missing: the NPU cannot run the quantized one.
 */
export function prepareNpuModel(folder: string): string {
  const source = path.join(folder, 'onnx', 'model.onnx')
  const target = path.join(folder, 'onnx', `${NPU_MODEL_FILE}.onnx`)
  if (!fs.existsSync(source)) {
    throw new Error(
      'The NPU needs the full-precision model file (onnx/model.onnx), and it is not on this computer.'
    )
  }
  if (fs.existsSync(target) && fs.statSync(target).mtimeMs >= fs.statSync(source).mtimeMs)
    return target
  const model = onnx.ModelProto.decode(fs.readFileSync(source))
  clampFp16Unsafe(model)
  if (hasFp16Unsafe(model)) throw new Error('The model still holds values fp16 cannot represent.')
  const partial = `${target}.partial`
  fs.writeFileSync(partial, onnx.ModelProto.encode(model).finish())
  fs.renameSync(partial, target)
  return target
}
