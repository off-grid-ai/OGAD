// Connects the Intel NPU's first compile of a chat model (npu-compile.ts) to the app: a request for the
// NPU starts it and is told why the GPU answers meanwhile, and a chat model downloaded on a machine whose
// NPU can run it (driver floor met) is compiled in the background, so its first NPU request is warm.
import { engineCandidates } from './backend-facts'
import { pickFreePort } from './free-port'
import { llm } from './llm'
import { chatModelFilePath, getActiveModel, onModelDownloaded } from './models-manager'
import { npuCompiler, npuWaitReason, type NpuCompilePriority } from './npu-compile'

/** A port for a compile's own server, away from the chat server's. */
const COMPILE_PORT = 39_871

async function npuUsable(): Promise<boolean> {
  // The OpenVINO build is the NPU's engine (backend-facts.ts names its folder).
  return (await engineCandidates('llm')).some(
    (candidate) => candidate.id === 'llama-openvino' && candidate.usable
  )
}

async function compileFor(
  modelId: string,
  priority: NpuCompilePriority,
  retry = false
): Promise<string | undefined> {
  // The loaded chat model when the request names none (or names it); another installed model by its file.
  const other = !!modelId && modelId !== getActiveModel()
  const modelPath = other ? ((await chatModelFilePath(modelId)) ?? undefined) : undefined
  if (other && !modelPath) return undefined
  const key = llm.npuCompileKeyFor(modelPath)
  if (!key) return undefined
  const now = npuCompiler.state(key)
  if (now.state === 'ready') return undefined
  if (now.state === 'cold' || retry || (priority === 'request' && now.state === 'queued')) {
    const port = await pickFreePort(COMPILE_PORT)
    const job = port === null ? null : llm.npuCompileJob(port, modelPath)
    if (!job) return 'NPU compile failed: no free port for the compile'
    return npuWaitReason(npuCompiler.compile(key, job, priority, retry))
  }
  return npuWaitReason(now)
}

/** Why a chat model cannot run on the NPU yet, starting its compile; undefined when it is compiled. */
export async function npuWait(modelId: string): Promise<string | undefined> {
  // No usable NPU (none, or its driver is too old): the router reports that reason itself.
  if (!(await npuUsable())) return undefined
  return compileFor(modelId, 'request')
}

/** Compile each chat model downloaded from now on, in the background, when this NPU can run it. A new
 *  download retries a compile that failed. Cancelled with the rest on quit (cancelNpuCompiles). */
export function prewarmNpuOnDownload(): void {
  onModelDownloaded((modelId) => {
    void (async () => {
      if (!(await npuUsable()) || !(await chatModelFilePath(modelId))) return
      await compileFor(modelId, 'prewarm', true)
    })().catch((error: unknown) => console.error('[npu-compile] prewarm failed to start:', error))
  })
}

export function cancelNpuCompiles(): void {
  npuCompiler.cancel()
}

