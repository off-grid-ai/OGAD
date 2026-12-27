// @vitest-environment node
/** Where the Snapdragon NPU route is offered: only on Windows arm64, usable only with the plugin. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { onnxQnnFact, qnnPluginPath } from '../onnx-qnn'

it('is absent off Windows arm64, and names the missing plugin on a build without it', () => {
  expect(onnxQnnFact('darwin', 'arm64', null)).toBeUndefined()
  expect(onnxQnnFact('win32', 'x64', null)).toBeUndefined()
  expect(onnxQnnFact('win32', 'arm64', null)).toEqual({
    usable: false,
    reason: { code: 'not-installed' }
  })
  expect(onnxQnnFact('win32', 'arm64', 'C:\\app\\qnn\\onnxruntime_providers_qnn.dll')).toEqual({
    usable: true
  })
})

it('looks for the plugin only on Windows arm64', () => {
  expect(qnnPluginPath('linux', 'x64')).toBeNull()
  expect(qnnPluginPath('win32', 'x64')).toBeNull()
  // This checkout carries the stock binding, which has no plugin folder.
  expect(qnnPluginPath('win32', 'arm64')).toBeNull()
})

let root = ''
afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true })
  root = ''
})

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

it('finds the plugin beside the binding Transformers.js loads, though its exports hide package.json', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qnn-'))
  const modules = path.join(root, 'node_modules')
  // As the packaged app has it: an exports map without ./package.json, and the binding beside it.
  write(
    path.join(modules, '@huggingface', 'transformers', 'package.json'),
    JSON.stringify({
      name: '@huggingface/transformers',
      exports: { '.': { require: './dist/t.cjs' } }
    })
  )
  write(path.join(modules, '@huggingface', 'transformers', 'dist', 't.cjs'), '')
  write(
    path.join(modules, 'onnxruntime-node', 'package.json'),
    JSON.stringify({ name: 'onnxruntime-node' })
  )
  const plugin = path.join(
    modules,
    'onnxruntime-node',
    'bin',
    'napi-v6',
    'win32',
    'arm64',
    'qnn',
    'onnxruntime_providers_qnn.dll'
  )
  const from = path.join(root, 'out', 'main', 'index.js')
  write(from, '')
  expect(qnnPluginPath('win32', 'arm64', from)).toBeNull()
  write(plugin, '')
  expect(qnnPluginPath('win32', 'arm64', from)).toBe(plugin)
})
