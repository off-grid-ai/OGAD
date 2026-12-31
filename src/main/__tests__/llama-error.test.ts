/**
 * Guards the llama-server failure classifier. The motivating bug: a shipped
 * build's bundled engine couldn't parse newer model archs and exited with
 * "unknown model architecture: 'gemma4'", but the app showed a blank
 * "Model installed but server is not running" — so it got misdiagnosed as a
 * code-signing problem for days. This maps the real stderr to a clear reason.
 */
import { describe, it, expect } from 'vitest'
import { classifyLlamaError, windowsDllMissingExit } from '../llama-error'

describe('classifyLlamaError', () => {
  it('flags an engine too old for the model architecture (the reported bug)', () => {
    const stderr = `llama_model_load: error loading model: error loading model architecture: unknown model architecture: 'gemma4'
common_init_from_params: failed to load model 'gemma-4-E4B-it-Q4_K_M.gguf'
main: exiting due to model loading error`
    const f = classifyLlamaError(stderr)
    expect(f?.code).toBe('engine_outdated')
    expect(f?.reason).toMatch(/too new/i)
    expect(f?.reason).toMatch(/gemma4/) // names the offending arch
  })

  it('handles qwen35 too', () => {
    expect(classifyLlamaError("unknown model architecture: 'qwen35'")?.code).toBe('engine_outdated')
  })

  it('flags a macOS-too-old (dyld) failure', () => {
    expect(
      classifyLlamaError('dyld: ... was built for newer macOS version than being run')?.code
    ).toBe('os_too_old')
  })

  it('flags out-of-memory on load', () => {
    expect(
      classifyLlamaError('ggml_metal_buffer: failed to allocate buffer, size = 9216.00 MiB')?.code
    ).toBe('out_of_memory')
  })

  it('names macOS, Windows, and Linux machines in the memory error', () => {
    const oom = 'ggml_metal_buffer: failed to allocate buffer, size = 9216.00 MiB'
    expect(classifyLlamaError(oom, 'darwin')?.reason).toContain('too large for this Mac')
    expect(classifyLlamaError(oom, 'win32')?.reason).toContain('too large for this Windows PC')
    expect(classifyLlamaError(oom, 'linux')?.reason).toContain('too large for this Linux computer')
  })

  it('flags a missing dylib', () => {
    expect(classifyLlamaError('dyld: Library not loaded: @rpath/libomp.dylib')?.code).toBe(
      'missing_library'
    )
  })

  it('names the Visual C++ runtime when Windows ends the engine for a missing DLL', () => {
    // Windows prints nothing for 0xC0000135; llm.ts adds this line when the exit status says so.
    const failure = classifyLlamaError('STATUS_DLL_NOT_FOUND (0xC0000135)', 'win32')
    expect(failure?.code).toBe('missing_library')
    expect(failure?.reason).toContain('Microsoft Visual C++')
    expect(windowsDllMissingExit(3221225781)).toBe(true)
    expect(windowsDllMissingExit(-1073741515)).toBe(true)
    expect(windowsDllMissingExit(1)).toBe(false)
    expect(windowsDllMissingExit(null)).toBe(false)
  })

  it('flags a corrupt model file', () => {
    expect(classifyLlamaError('gguf_init_from_file: invalid magic characters')?.code).toBe(
      'model_corrupt'
    )
  })

  it('says a model made for another engine cannot run here, not that it is corrupt', () => {
    // The OGAI-E fork's NVQ2 (type 142) is inside the bundled engine's type range but unregistered.
    const nvq2 = [
      "gguf_init_from_file_impl: tensor 'blk.0.attn_q.weight' of type 142 ((null)) has 4096 elements per row, not a multiple of block size (0)",
      'gguf_init_from_file_impl: failed to read tensor info',
      'llama_model_load: error loading model: llama_model_loader: failed to load model from /m/x.gguf'
    ].join('\n')
    expect(classifyLlamaError(nvq2)).toEqual({
      code: 'model_unsupported',
      reason:
        "This model was made for a different engine and can't run on this computer. Delete it, or choose another model."
    })
    expect(
      classifyLlamaError(
        "gguf_init_from_file_impl: tensor 'w' has invalid ggml type 200. should be in [0, 144)\nfailed to load model"
      )?.code
    ).toBe('model_unsupported')
    // A truncated download stays the corrupt case.
    expect(
      classifyLlamaError(
        'gguf_init_from_file_impl: failed to read tensor data\nllama_model_load: error loading model: failed to load model'
      )?.code
    ).toBe('model_corrupt')
  })

  it('classifies native port contention as another program, not model corruption (#146)', () => {
    const failure = classifyLlamaError('error: listen tcp 127.0.0.1:8439: address already in use')
    expect(failure).toEqual({
      code: 'port_in_use',
      reason:
        'Another program, often a second copy of Off Grid AI, is using what the chat model needs (port 8439). Close it, then restart the chat model in Settings.'
    })
  })

  it('names the port that is taken, never a line number from the stack trace', () => {
    const stack = '\n    at Server.setupListenHandle [as _listen2] (node:net:1997:21)'
    expect(
      classifyLlamaError(`Error: listen EADDRINUSE: address already in use 127.0.0.1:41234${stack}`)
        ?.reason
    ).toContain('(port 41234)')
    expect(
      classifyLlamaError(`${stack}\nError: listen EADDRINUSE: address already in use`)?.reason
    ).not.toMatch(/\d/)
    for (const noise of ['at start (/app/out/main/index.js:8812:14)', '[12:34:56] starting'])
      expect(
        classifyLlamaError(`${noise}\nError: listen EADDRINUSE: address already in use`)?.reason
      ).not.toMatch(/\d/)
  })

  describe('GPU driver missing a required extension', () => {
    // Verbatim capture from a hybrid-graphics Windows laptop (AMD Radeon 740M iGPU +
    // NVIDIA RTX 4050 dGPU, both 2025 drivers). Every launch failed here and fell
    // through to the CPU engine, while Health showed a blank "server is not running".
    const REAL_STDERR = `ggml_vulkan: Found 2 Vulkan devices:
ERROR: loader_validate_device_extensions: Device extension VK_KHR_shader_bfloat16 not supported by selected physical device or enabled layers.
ERROR: vkCreateDevice: Failed to validate extensions in list
llama_model_load: error loading model: vk::PhysicalDevice::createDevice: ErrorExtensionNotPresent
common_init_from_params: failed to load model 'gemma-4-E4B-it-Q4_K_M.gguf'
main: exiting due to model loading error`

    it('classifies it as a GPU driver gap', () => {
      expect(classifyLlamaError(REAL_STDERR)?.code).toBe('gpu_unsupported')
    })

    it('names the missing extension so the reason is actionable', () => {
      expect(classifyLlamaError(REAL_STDERR)?.reason).toContain('VK_KHR_shader_bfloat16')
    })

    it('says GPU work fell back to the CPU engine', () => {
      expect(classifyLlamaError(REAL_STDERR)?.reason).toMatch(/cpu engine/i)
    })

    // THE ORDERING GUARD. This stderr also contains "failed to load model", which the
    // model_corrupt branch matches. If gpu_unsupported is ever moved below it, a
    // perfectly good download gets reported as corrupt and the user re-downloads
    // several GB for nothing. This test fails the moment that ordering breaks.
    it('is not misreported as a corrupt model despite the "failed to load model" line', () => {
      expect(REAL_STDERR).toContain('failed to load model') // the decoy is really present
      expect(classifyLlamaError(REAL_STDERR)?.code).not.toBe('model_corrupt')
    })

    it('still classifies when the loader trace is absent, without naming an extension', () => {
      const f = classifyLlamaError(
        'llama_model_load: error loading model: vk::PhysicalDevice::createDevice: ErrorExtensionNotPresent'
      )
      expect(f?.code).toBe('gpu_unsupported')
      expect(f?.reason).not.toMatch(/VK_/)
    })

    // A Vulkan OOM is a DIFFERENT failure with a different remedy (smaller model),
    // and it must keep its own classification rather than being swallowed here.
    it('leaves a Vulkan out-of-device-memory failure classified as OOM', () => {
      expect(
        classifyLlamaError(
          'ggml_vulkan: Device memory allocation failed: VK_ERROR_OUT_OF_DEVICE_MEMORY'
        )?.code
      ).toBe('out_of_memory')
    })
  })

  it('returns null for healthy / unrecognized output (caller falls back)', () => {
    expect(classifyLlamaError('srv  load_model: loading model ... server is listening')).toBeNull()
    expect(classifyLlamaError('')).toBeNull()
  })
})
