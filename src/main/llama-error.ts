// Turn llama-server's stderr into a human, actionable reason when it dies on
// load. Kept pure + Electron-free so it's unit-testable (see __tests__). The app
// otherwise shows a blank "Model installed but server is not running", which has
// led to real users (and us) guessing at code-signing when the truth was in the
// stderr the whole time — e.g. "unknown model architecture: 'gemma4'".

import { deviceNoun, type DevicePlatform } from '../shared/device'
import { MODEL_UNSUPPORTED_REASON } from '../shared/model-support'

export interface LlamaFailure {
  /** Stable code for UI/branching. */
  code:
    | 'engine_outdated'
    | 'os_too_old'
    | 'out_of_memory'
    | 'gpu_unsupported'
    | 'gpu_fault'
    | 'speculation_unsupported'
    | 'missing_library'
    | 'model_unsupported'
    | 'model_corrupt'
    | 'port_in_use'
    | 'unknown'
  /** One-line, user-facing explanation + what to do. */
  reason: string
}

export const WINDOWS_DLL_MISSING_REASON =
  'The model engine could not start: a Windows library it needs is missing (usually the Microsoft Visual C++ runtime). Reinstall Off Grid AI, or install the Microsoft Visual C++ Redistributable.'

/** Windows' exit status for a program whose DLL is missing (STATUS_DLL_NOT_FOUND), as Node reports
 *  it: unsigned on some versions, signed on others. */
export function windowsDllMissingExit(code: number | null): boolean {
  return code === 0xc0000135 || code === 0xc0000135 - 0x1_0000_0000
}

/** The model needs a newer engine than this app has. `architecture` is the kind the engine did not know. */
export function modelTooNewReason(architecture?: string): string {
  return `This model${architecture ? ` (${architecture})` : ''} is too new for this version of Off Grid AI. Update Off Grid AI, or pick another model.`
}

export const FILE_MISSING_REASON =
  'A file the model needs to run is missing. Install Off Grid AI again.'

/** Nothing said why. */
export const DID_NOT_START_REASON =
  "The chat model didn't start. Restart it in Settings, or pick a smaller one."

/** It was started again as often as we try. */
export const KEEPS_STOPPING_REASON =
  'The chat model keeps stopping. Pick a smaller one, or restart Off Grid AI.'

export const GPU_FAULT_PATTERN =
  /compute error|cuda error|ggml_cuda|device lost|ErrorDeviceLost|vk::DeviceLostError|failed to allocate|out of memory|cudaMalloc/i

/** One source of truth for a live second-instance conflict, whether it is detected before spawn
 * from process ownership or reported by the native engine as EADDRINUSE. */
export function modelPortConflictReason(port?: number): string {
  return `Another program, often a second copy of Off Grid AI, is using what the chat model needs${port ? ` (port ${port})` : ''}. Close it, then restart the chat model in Settings.`
}

/**
 * Classify the most recent llama-server stderr. Returns null if nothing in the
 * text looks like a known fatal cause (so callers can fall back to a generic
 * message). Order matters: most specific first.
 */
export function classifyLlamaError(
  stderr: string,
  platform: DevicePlatform = process.platform
): LlamaFailure | null {
  const s = (stderr || '').toLowerCase()
  if (!s.trim()) return null

  if (/eaddrinuse|address already in use|failed to (bind|listen).*port/.test(s)) {
    // Only a number the message calls a port, or one after the address in use. A line of code
    // (`index.js:8812`) or a time (`12:34`) is neither.
    const port = stderr.match(
      /\b(?:port[\s:=]+|(?:address already in use|bind|listen)\b[^\n]*?(?:\d+\.\d+\.\d+\.\d+|localhost|::1?\]?):)(\d{2,5})\b/i
    )?.[1]
    return {
      code: 'port_in_use',
      reason: modelPortConflictReason(port ? Number(port) : undefined)
    }
  }

  // The model's architecture is newer than the bundled engine understands.
  // e.g. "error loading model architecture: unknown model architecture: 'gemma4'"
  if (/unknown model architecture|unsupported model architecture|unknown architecture/.test(s)) {
    const arch = stderr.match(/architecture:?\s*'([^']+)'/i)?.[1]
    return {
      code: 'engine_outdated',
      reason: modelTooNewReason(arch)
    }
  }

  // The native binary requires a newer macOS than the user is running (dyld).
  if (
    /newer than the running os|built for (mac\s?os|ios).*newer|minimum.*os.*version|dyld.*newer/.test(
      s
    )
  ) {
    return {
      code: 'os_too_old',
      reason: 'The model engine needs a newer version of macOS than this Mac is running.'
    }
  }

  // Memory pressure on load (Metal/host alloc, OOM kill).
  if (
    /failed to allocate|out of memory|insufficient memory|cannot allocate|ggml_metal.*alloc|unable to allocate|vk_error_out_of_device_memory|oom/.test(
      s
    )
  ) {
    return {
      code: 'out_of_memory',
      reason: `Out of memory - this model is too large for this ${deviceNoun(platform)}. Try a smaller model or Conservative mode.`
    }
  }

  // The GPU backend could not create a logical device because the driver does not
  // expose an extension the engine asked for. MUST stay above `model_corrupt`: the
  // same stderr carries llama.cpp's generic "failed to load model" line, so a lower
  // placement reports a working GPU-less machine as a corrupt download.
  //
  // Real capture from a hybrid-graphics Windows laptop (AMD iGPU + NVIDIA dGPU):
  //   loader_validate_device_extensions: Device extension VK_KHR_shader_bfloat16
  //     not supported by selected physical device or enabled layers
  //   vkCreateDevice: Failed to validate extensions in list
  //   llama_model_load: error loading model:
  //     vk::PhysicalDevice::createDevice: ErrorExtensionNotPresent
  if (
    /errorextensionnotpresent|loader_validate_device_extensions|failed to validate extensions in list/.test(
      s
    )
  ) {
    // Name the extension when the loader trace includes it - "your driver is missing
    // VK_KHR_shader_bfloat16" is actionable; "GPU setup failed" is not.
    const ext = stderr.match(/device extension\s+(VK_[A-Za-z0-9_]+)/i)?.[1]
    return {
      code: 'gpu_unsupported',
      reason: ext
        ? `GPU acceleration is unavailable - this graphics driver does not support ${ext}. Chat is running on the CPU engine, which is slower.`
        : 'GPU acceleration is unavailable - this graphics driver is missing a feature the GPU engine needs. Chat is running on the CPU engine, which is slower.'
    }
  }

  // Speculative decoding is optional. Some GGUFs do not contain MTP layers, and
  // an unrelated draft model can have an incompatible vocabulary. Neither case
  // means the selected target model is broken.
  if (
    /doesn'?t contain mtp layers|failed to create mtp context|target and draft vocabs are not compatible|draft model vocab type must match target model/.test(
      s
    )
  ) {
    return {
      code: 'speculation_unsupported',
      reason: 'This model does not support the selected speculative decoding mode.'
    }
  }

  // Windows ends a program whose DLL is missing with 0xC0000135 and prints nothing; without the
  // Microsoft Visual C++ runtime beside it (or installed), llama-server exits this way at once.
  if (/0xc0000135|status_dll_not_found/.test(s)) {
    return { code: 'missing_library', reason: WINDOWS_DLL_MISSING_REASON }
  }

  // A required dylib is missing or unloadable.
  if (
    /library not loaded|image not found|dyld: .*not found|no such file.*\.dylib|symbol not found/.test(
      s
    )
  ) {
    return {
      code: 'missing_library',
      reason: FILE_MISSING_REASON
    }
  }

  if (GPU_FAULT_PATTERN.test(stderr)) {
    return { code: 'gpu_fault', reason: 'The GPU stopped responding.' }
  }

  // A tensor type this engine does not know: the model was made for another engine (the OGAI-E
  // fork's NVQ2, type 142). MUST stay above `model_corrupt`: the same stderr carries the generic
  // "failed to load model" line. An unregistered type inside the type range has block size 0
  // ("…of type 142 ((null)) has 4096 elements per row, not a multiple of block size (0)"); one past
  // it is "invalid ggml type". A truncated file never prints either.
  if (
    /invalid ggml type|unknown ggml type|unsupported tensor type|not a multiple of block size \(0\)/.test(
      s
    )
  ) {
    return { code: 'model_unsupported', reason: MODEL_UNSUPPORTED_REASON }
  }

  // Corrupt / truncated weights.
  if (
    /failed to load model|invalid magic|tensor.*not found|gguf.*(invalid|corrupt|truncat)|done_getting_tensors.*wrong/.test(
      s
    )
  ) {
    return {
      code: 'model_corrupt',
      reason: 'The model file looks corrupt or incomplete. Re-download it from Models.'
    }
  }

  return null
}
