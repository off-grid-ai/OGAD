// @vitest-environment node
/**
 * The NPU's fp16-safe model copy: a real ONNX graph with a BERT-style float32-min attention mask is
 * clamped to -1e4, ONNX Runtime (CPU) gives the same answer before and after, and the copy is made once.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as ort from 'onnxruntime-node'
import { onnx } from 'onnx-proto'
import { afterEach, expect, it } from 'vitest'
import { clampFp16Unsafe, hasFp16Unsafe, prepareNpuModel } from '../onnx-fp16-safe'

const F32_MIN = -3.4028234663852886e38
const FLOAT = 1

function scalar(name: string, value: number): onnx.INodeProto {
  const raw = new Uint8Array(4)
  new DataView(raw.buffer).setFloat32(0, value, true)
  return {
    opType: 'Constant',
    output: [name],
    attribute: [
      {
        name: 'value',
        type: onnx.AttributeProto.AttributeType.TENSOR,
        t: { dataType: FLOAT, rawData: raw }
      }
    ]
  }
}

const io = (name: string): onnx.IValueInfoProto => ({
  name,
  type: { tensorType: { elemType: FLOAT, shape: { dim: [{ dimValue: 1 }, { dimValue: 4 }] } } }
})

/** softmax(scores + (1 - mask) * maskValue): the shape of a BERT attention mask. */
function maskModel(maskValue: number): Uint8Array {
  return onnx.ModelProto.encode({
    irVersion: 8,
    opsetImport: [{ domain: '', version: 17 }],
    graph: {
      name: 'mask',
      node: [
        scalar('one', 1),
        scalar('big', maskValue),
        { opType: 'Sub', input: ['one', 'mask'], output: ['inv'] },
        { opType: 'Mul', input: ['inv', 'big'], output: ['bias'] },
        { opType: 'Add', input: ['scores', 'bias'], output: ['masked'] },
        {
          opType: 'Softmax',
          input: ['masked'],
          output: ['probs'],
          attribute: [{ name: 'axis', type: onnx.AttributeProto.AttributeType.INT, i: -1 }]
        }
      ],
      input: [io('scores'), io('mask')],
      output: [io('probs')]
    }
  }).finish()
}

async function run(model: Uint8Array): Promise<number[]> {
  const session = await ort.InferenceSession.create(model)
  const out = await session.run({
    scores: new ort.Tensor('float32', Float32Array.from([2, 1, 0.5, 3]), [1, 4]),
    mask: new ort.Tensor('float32', Float32Array.from([1, 1, 1, 0]), [1, 4])
  })
  await session.release()
  return Array.from(out.probs?.data as Float32Array)
}

let folder = ''
afterEach(() => {
  if (folder) fs.rmSync(folder, { recursive: true, force: true })
  folder = ''
})

it('finds the float32-min mask, sets it to -1e4, and the answer does not change', async () => {
  const bytes = maskModel(F32_MIN)
  const model = onnx.ModelProto.decode(bytes)
  expect(hasFp16Unsafe(model)).toBe(true)
  const before = await run(bytes)
  expect(clampFp16Unsafe(model)).toBe(1)
  expect(hasFp16Unsafe(model)).toBe(false)
  const after = await run(onnx.ModelProto.encode(model).finish())
  after.forEach((value, i) => expect(value).toBeCloseTo(before[i] ?? NaN, 6))
  // The padded token is still masked out.
  expect(after[3]).toBeLessThan(1e-6)
  // In fp16 the old value is -inf, and 0 * -inf is NaN: the bug this prevents.
  expect(Number.isNaN(0 * -Infinity)).toBe(true)
})

it('leaves an fp16-safe model alone', () => {
  expect(clampFp16Unsafe(onnx.ModelProto.decode(maskModel(-1e4)))).toBe(0)
})

it('writes onnx/model_npu.onnx once beside the full-precision file, and refuses without it', () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-npu-model-'))
  expect(() => prepareNpuModel(folder)).toThrow(/full-precision model file/)
  fs.mkdirSync(path.join(folder, 'onnx'))
  fs.writeFileSync(path.join(folder, 'onnx', 'model.onnx'), maskModel(F32_MIN))
  const target = prepareNpuModel(folder)
  expect(target).toBe(path.join(folder, 'onnx', 'model_npu.onnx'))
  expect(hasFp16Unsafe(onnx.ModelProto.decode(fs.readFileSync(target)))).toBe(false)
  const made = fs.statSync(target).mtimeMs
  expect(prepareNpuModel(folder)).toBe(target)
  expect(fs.statSync(target).mtimeMs).toBe(made)
})
