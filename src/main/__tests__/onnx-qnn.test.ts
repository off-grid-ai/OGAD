// @vitest-environment node
/** Where the Snapdragon NPU route is offered: only on Windows arm64, usable only with the plugin. */
import { expect, it } from 'vitest'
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
