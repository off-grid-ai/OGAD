import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KOKORO_ONNX_ID, kokoroDtype, kokoroPackage } from '../tts-kokoro-package'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function folderWith(weight?: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kokoro-package-'))
  roots.push(root)
  const dir = path.join(root, KOKORO_ONNX_ID)
  fs.mkdirSync(path.join(dir, 'onnx'), { recursive: true })
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json'])
    fs.writeFileSync(path.join(dir, name), '{}')
  if (weight) fs.writeFileSync(path.join(dir, 'onnx', weight), 'w')
  return root
}

describe('the Kokoro package a chip loads', () => {
  it('runs Core ML, CUDA and WebGPU on FP32 and the processor on q8', () => {
    expect(kokoroDtype('coreml')).toBe('fp32')
    expect(kokoroDtype('cuda')).toBe('fp32')
    expect(kokoroDtype('cpu')).toBe('q8')
    expect(kokoroDtype('dml')).toBe('fp16')
  })

  it('is missing until its weights are on disk: the first voice run downloads it', () => {
    expect(kokoroPackage('coreml', [folderWith()])).toBeNull()
    expect(kokoroPackage('coreml', [folderWith('model_quantized.onnx')])).toBeNull()
    expect(kokoroPackage('coreml', [folderWith('model.onnx')])).toMatchObject({ dtype: 'fp32' })
  })

  it('lets the processor reuse a complete FP32 package', () => {
    expect(kokoroPackage('cpu', [folderWith('model.onnx')])).toMatchObject({ dtype: 'fp32' })
    expect(kokoroPackage('cpu', [folderWith('model_quantized.onnx')])).toMatchObject({
      dtype: 'q8'
    })
  })
})
