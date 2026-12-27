// Windows: ONNX Runtime's CUDA addon (from the performance pack) replaces the stock addon, which
// carries DirectML and WebGPU. Loading it on a machine where CUDA cannot start would leave voice
// and search on the CPU, so it is loaded only after one embedding has run on CUDA in a helper.
// The result is kept per pack and driver version, so a driver update tests again.

import fs from 'node:fs'
import path from 'node:path'
import { cachedNvidiaDriverVersion } from '../nvidia-driver'
import {
  failedHere,
  matches,
  PROBE_CHECK,
  onnxCudaVerified,
  packRoot,
  readRecord,
  type ProbeRecord
} from './onnx-cuda-verified'
import { resolveTransformersPackage, modelReadDirectories } from '../model-paths'
import { chosenModelsDir, modelsDir } from '../runtime-env'
import { DEFAULT_EMBEDDER } from '../embedding-models'

const PROBE_TIMEOUT_MS = 120_000

function needsProbe(root: string): boolean {
  return (
    !matches(readRecord(path.join(root, 'onnx-cuda-verified.json')), root) &&
    !failedHere(readRecord(path.join(root, 'onnx-cuda-failed.json')), root)
  )
}

let running: Promise<boolean> | null = null

/** This Windows machine has the pack, and its CUDA check has not run for this pack and driver. */
export function probeOwed(): boolean {
  if (process.platform !== 'win32' || process.arch !== 'x64') return false
  const root = packRoot()
  return !!root && needsProbe(root)
}

/** Run the CUDA check, and when CUDA passes, move voice and search onto it. */
export async function probeOnnxCudaAndRestart(): Promise<boolean> {
  if (!(await probeOnnxCuda())) return false
  const [{ invalidateBackendFacts }, { embeddings }, { ttsOnnxRuntime }] = await Promise.all([
    import('../backend-facts'),
    import('../embeddings'),
    import('../tts')
  ])
  invalidateBackendFacts()
  await Promise.all([embeddings.restart(), ttsOnnxRuntime.restart()])
  return true
}

/** Run one embedding on CUDA in a helper and record the result. Windows only; true when CUDA ran.
 *  Waits until the default embedder is on disk, so an offline machine is not marked failed. */
export function probeOnnxCuda(): Promise<boolean> {
  if (process.platform !== 'win32' || process.arch !== 'x64') return Promise.resolve(false)
  const root = packRoot()
  if (!root || !needsProbe(root)) return Promise.resolve(onnxCudaVerified().usable)
  if (
    !resolveTransformersPackage(DEFAULT_EMBEDDER.model, 'model.onnx', modelReadDirectories()) &&
    !resolveTransformersPackage(
      DEFAULT_EMBEDDER.model,
      'model_quantized.onnx',
      modelReadDirectories()
    )
  ) {
    return Promise.resolve(false)
  }
  running ??= runProbe(root).finally(() => {
    running = null
  })
  return running
}

async function runProbe(root: string): Promise<boolean> {
  const [{ forkHelper }, { onnxHelperEnv }, { builtWorkerEntry }] = await Promise.all([
    import('./utility-host'),
    import('./onnx-runtime-env'),
    import('../embeddings')
  ])
  // The search helper's own lookup: this module is built into a chunk folder, where __dirname is
  // not the folder that holds embeddings-worker.js. Running from source there is no built helper,
  // and that is not a CUDA failure, so nothing is recorded.
  const entry = builtWorkerEntry()
  if (!entry) return false
  const record: ProbeRecord = {
    packRoot: root,
    driver: cachedNvidiaDriverVersion(),
    at: new Date().toISOString(),
    check: PROBE_CHECK
  }
  let helper: Awaited<ReturnType<typeof forkHelper>> | null = null
  try {
    helper = forkHelper(
      entry,
      {
        modelsDir: modelsDir(),
        chosenModelsDir: chosenModelsDir(),
        modelReadDirectories: modelReadDirectories(),
        devices: ['cuda']
      },
      { serviceName: 'offgrid-onnx-cuda-probe', label: 'GPU check', env: onnxHelperEnv('force') }
    )
    const started = helper
    const device = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('The CUDA check timed out.')),
        PROBE_TIMEOUT_MS
      )
      started.on(
        'message',
        (response: { id: number; vectors?: unknown; device?: string; error?: string }) => {
          if (response.id !== 1 || (!response.vectors && !response.error)) return
          clearTimeout(timer)
          if (response.error) reject(new Error(response.error))
          else resolve(response.device ?? 'cpu')
        }
      )
      started.on('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`The CUDA check stopped (exit code ${code}).`))
      })
      started.postMessage({ id: 1, texts: ['probe'], model: DEFAULT_EMBEDDER.model })
    })
    if (device !== 'cuda') throw new Error(`ONNX Runtime ran on ${device}, not CUDA.`)
    fs.writeFileSync(path.join(root, 'onnx-cuda-verified.json'), JSON.stringify(record))
    fs.rmSync(path.join(root, 'onnx-cuda-failed.json'), { force: true })
    console.log('[ONNX] CUDA verified for voice and search')
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fs.writeFileSync(
      path.join(root, 'onnx-cuda-failed.json'),
      JSON.stringify({ ...record, error: message })
    )
    console.warn(
      '[ONNX] CUDA check failed; voice and search keep DirectML, WebGPU or CPU:',
      message
    )
    return false
  } finally {
    await helper?.terminate()
  }
}
