// Core ML picture models, on the Mac's Neural Engine: a folder of compiled parts, drawn by our `coreml-sd` helper.
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { ImageGenerationProgressContract } from '../../shared/image-generation-contract'
import { beginRuntimeBackend } from '../runtime-backends'
import { binRoots } from '../runtime-env'
import { buildCoreMLArgs, type CoreMLArgsInput } from './args'
import { initialProgressState, reduceProgress } from './progress'
import { hasMlmodelc } from './runtime-detect'

let child: ChildProcess | null = null

function helper(): string | null {
  if (process.platform !== 'darwin') return null
  return (
    binRoots()
      .map((root) => path.join(root, 'coreml-sd', 'coreml-sd'))
      .find((file) => fs.existsSync(file)) ?? null
  )
}

export function isCoreMLModelDir(model: string): boolean {
  if (process.platform !== 'darwin') return false
  try {
    return fs.statSync(model).isDirectory() && hasMlmodelc(fs.readdirSync(model))
  } catch {
    return false
  }
}

export function cancelCoreML(): void {
  child?.kill('SIGKILL')
}

/** Draws to `outPath`, and says which seed it used. */
export function runCoreML(
  input: CoreMLArgsInput,
  onProgress?: (progress: ImageGenerationProgressContract) => void
): Promise<{ seed: number }> {
  const program = helper()
  if (!program) throw new Error('Core ML helper (coreml-sd) not found in resources/bin/coreml-sd.')
  return new Promise((resolve, reject) => {
    // Its libraries are found beside it.
    const running = spawn(program, buildCoreMLArgs(input), { cwd: path.dirname(program) })
    child = running
    const backend = beginRuntimeBackend('image', input.model)
    let log = ''
    let recent = ''
    let progress = initialProgressState(input.seed)
    const heard = (data: Buffer): void => {
      const text = data.toString()
      log += text
      backend.observe(text, true)
      // A progress line can arrive in two pieces.
      recent = `${recent}${text}`.slice(-2048)
      const { state, event } = reduceProgress(progress, recent, input.steps)
      progress = state
      if (event) onProgress?.(event)
    }
    running.stdout.on('data', heard)
    running.stderr.on('data', heard)
    running.on('error', (error) => {
      child = null
      backend.fail(error)
      reject(error)
    })
    running.on('close', (code) => {
      child = null
      backend.stop()
      if (code === 0) resolve({ seed: progress.resolvedSeed })
      else reject(new Error(`Image generation failed (exit ${String(code)}): ${log.slice(-400)}`))
    })
  })
}
