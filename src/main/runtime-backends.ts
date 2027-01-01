import type { RuntimeBackend, RuntimeId } from '../shared/runtime-backends'
import { currentAIRequest } from './ai-request-log'

const live = new Map<RuntimeId, RuntimeBackend>()

/** Observes model loads for opt-in usage statistics: when one starts, and how it ended. */
export interface RuntimeLoadObserver {
  started(load: {
    id: RuntimeId
    model: string
  }): (
    outcome:
      | { state: 'loaded'; backend?: string }
      | { state: 'error'; error: unknown }
      | { state: 'stopped' }
  ) => void
}
let loadObserver: RuntimeLoadObserver | undefined
/** A load superseded by a newer one for the same runtime ends as stopped. */
const unsettledLoads = new Map<RuntimeId, () => void>()

export function setRuntimeLoadObserver(next: RuntimeLoadObserver | undefined): void {
  loadObserver = next
}

export function runtimeBackendSnapshot(): RuntimeBackend[] {
  return [...live.values()].map((value) => ({ ...value }))
}

/** A process-scoped lease prevents late output/exit from replacing a newer model. */
export function beginRuntimeBackend(
  id: RuntimeId,
  model: string
): {
  recordRequest: (request?: ReturnType<typeof currentAIRequest>) => void
  ready: (
    backend?: string,
    device?: string,
    detail?: string,
    takeover?: string,
    build?: string
  ) => void
  stop: () => void
  fail: (error: unknown) => void
} {
  // A crash is kept until the next successful load, and an engine that loads per job keeps
  // what it last ran on, so the next attempt does not wipe either from Settings.
  const previous = live.get(id)
  const record: RuntimeBackend = {
    id,
    model,
    state: 'loading',
    loadingSince: Date.now(),
    ...(previous?.lastError ? { lastError: previous.lastError } : {}),
    ...(previous?.lastRun ? { lastRun: previous.lastRun } : {})
  }
  const startingRequest = currentAIRequest()
  live.set(id, record)
  unsettledLoads.get(id)?.()
  let settle: ReturnType<RuntimeLoadObserver['started']> | undefined
  try {
    settle = loadObserver?.started({ id, model })
  } catch {
    /* Statistics must never break a load. */
  }
  const supersede = (): void => {
    const done = settle
    settle = undefined
    if (unsettledLoads.get(id) === supersede) unsettledLoads.delete(id)
    try {
      done?.({ state: 'stopped' })
    } catch {
      /* Statistics must never break a load. */
    }
  }
  if (settle) unsettledLoads.set(id, supersede)
  const update = (value: Partial<RuntimeBackend>): void => {
    if (live.get(id) === record && record.state !== 'stopped' && record.state !== 'error') {
      const wasLoading = record.state === 'loading'
      Object.assign(record, value)
      startingRequest?.useRuntime(record)
      // Re-read after the assignment: the guard above narrowed the type of the old value.
      const state = (record as RuntimeBackend).state as RuntimeBackend['state']
      if (wasLoading && state !== 'loading' && settle) {
        const done = settle
        settle = undefined
        if (unsettledLoads.get(id) === supersede) unsettledLoads.delete(id)
        try {
          done(
            state === 'loaded'
              ? { state: 'loaded', ...(record.backend ? { backend: record.backend } : {}) }
              : state === 'error'
                ? { state: 'error', error: record.detail }
                : { state: 'stopped' }
          )
        } catch {
          /* Statistics must never break a load. */
        }
      }
    }
  }
  return {
    /** Capture this process, not whichever process is currently in the global list. */
    recordRequest: (request = currentAIRequest()): void => {
      request?.useRuntime(record)
    },
    ready: (
      backend?: string,
      device?: string,
      detail?: string,
      takeover?: string,
      build?: string
    ): void => {
      update({
        state: 'loaded',
        loadingSince: undefined,
        lastError: undefined,
        takeover,
        ...(build ? { build } : {}),
        ...(backend ? { backend } : {}),
        ...(device ? { device } : {}),
        ...(detail ? { detail, fallbackReason: detail } : { fallbackReason: undefined })
      })
    },
    stop: (): void =>
      update({
        state: 'stopped',
        loadingSince: undefined,
        ...(record.backend
          ? { lastRun: { backend: record.backend, device: record.device, at: Date.now() } }
          : {}),
        backend: undefined,
        device: undefined
      }),
    fail: (error: unknown): void => {
      const message = String(error instanceof Error ? error.message : error).slice(0, 1000)
      update({
        state: 'error',
        loadingSince: undefined,
        backend: undefined,
        device: undefined,
        detail: message,
        lastError: message
      })
    }
  }
}

export function providerLabel(device: string): string {
  return (
    (
      {
        cuda: 'CUDA',
        dml: 'DirectML',
        directml: 'DirectML',
        coreml: 'Core ML',
        qnn: 'NPU (QNN)',
        hexagon: 'NPU (QNN)',
        webgpu: 'WebGPU',
        cpu: 'CPU',
        wasm: 'CPU (WASM)',
        mps: 'Metal'
      } as Record<string, string>
    )[device] ?? device
  )
}
