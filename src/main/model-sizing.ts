// Pure model-sizing math, extracted so model selection is unit-testable WITHOUT Electron/os/fs. No side effects; the only import is
// the shared (pure) fit-verdict source, re-exported so both this main-process
// module and the renderer badge use one definition.
//
// "Configure for me" once picked the LARGEST fitting model, and an 8B at 64K froze a
// 16GB Mac. chooseChatModel() picks the largest that fits COMFORTABLY.

// The RAM-fit verdict is defined once in shared/ and re-exported here so existing
// main-process importers (setup.ts, tests) are unchanged while the renderer badge
// imports the same source directly — one rule, no drift.
export {
  fitLevel,
  fitTier,
  isLoadableOnDevice,
  type FitLevel,
  type FitTier
} from '../shared/model-fit'

export type KvCacheType = 'f16' | 'q8_0' | 'q4_0'
export type PerformanceMode = 'conservative' | 'balanced' | 'extreme'

export interface SizingModel {
  id?: string
  kind: string
  params?: number
  minRamGb?: number
  files?: { sizeBytes?: number }[]
}

/** Total on-disk size (bytes) of a model's files. */
export function totalBytes(m: SizingModel): number {
  return (m.files ?? []).reduce((s, f) => s + (f.sizeBytes ?? 0), 0)
}

/** The RECOMMENDED parameter size for a default pick by RAM + mode — distinct from
 *  the absolute max a machine *could* run. A 16GB Mac should default to a ~4B model,
 *  not the 8B it can technically load (an 8B at a big context froze a 16GB Mac, and
 *  even when safe it's heavy). Disk size alone can't separate 4B from 8B (similar
 *  bytes), so we cap by params. Conservative steps down a tier; Extreme steps up. */
export function recommendedParamCeiling(ramGb: number, mode: PerformanceMode): number {
  // Hard RAM envelope: an 8B only makes sense at 24GB+. So 8–16GB stays at 4B in
  // EVERY mode (Extreme included) — Extreme on 16GB must not jump to an 8B.
  if (mode === 'conservative') {
    if (ramGb < 8) return 1.5
    if (ramGb < 24) return 2 // 16GB conservative → ~2B
    if (ramGb < 32) return 4 // 24GB conservative → 4B
    return 8 // 32GB+ conservative → 8B
  }
  if (mode === 'extreme') {
    if (ramGb < 24) return 4 // 16GB extreme → still 4B (NOT 8B)
    if (ramGb < 32) return 8 // 24GB
    if (ramGb < 48) return 14 // 32GB
    return 32
  }
  // balanced
  if (ramGb < 8) return 2
  if (ramGb < 24) return 4 // 8–16GB → 4B
  if (ramGb < 32) return 8 // 24GB → 8B
  if (ramGb < 48) return 14 // 32GB → ~13B
  return 32 // 48GB+
}

/** Curated default model ids by RAM + mode, tried before the size heuristic. A
 *  16GB Mac defaults to Gemma 4 E2B (light, fast, ~3GB). Returns [] for tiers we
 *  leave to chooseChatModel. Each id is still weight-budget-checked by the caller,
 *  so a curated pick that wouldn't fit falls through to the heuristic. */
export function preferredModelIds(ramGb: number, mode: PerformanceMode): string[] {
  if (ramGb < 24) {
    // Prefer models that read images, so the Vision capability works. Qwen 3.5 has vision built in
    // and leads its sizes (October 2026 audit): conservative → 2B; balanced & extreme → 4B, with the
    // 2B as the fallback when the weight budget is too tight.
    if (mode === 'conservative') return ['unsloth/Qwen3.5-2B-GGUF', 'unsloth/Qwen3.5-0.8B-GGUF']
    return ['unsloth/Qwen3.5-4B-GGUF', 'unsloth/Qwen3.5-2B-GGUF'] // balanced + extreme → 4B, 2B fallback
  }
  return [] // 24GB+ → size heuristic (chooseChatModel)
}

// --- Never-block loading (ported from mobile: warn, don't block) ---
//
// The rule: the UI must NEVER hide or hard-disable a model the machine could load
// at all. It shows a fit chip (easy/fits/tight/won't fit) and, past the comfort
// ceiling, offers "Load anyway" instead of a dead end. Only the physics floor
// below can truly refuse a load — the point where the OS would kill the app.

// fitTier / isLoadableOnDevice / FitTier now live in ../shared/model-fit (the functions are
// re-exported above) so the renderer browse chip and this loader share ONE definition + fractions.

/** The hard headroom (GB) a "Load anyway" must still leave free after the model's
 *  weights are resident, or the OS starts killing the app. Below this we refuse
 *  even an explicit override — this is the ONE true block. */
export const OVERRIDE_SURVIVAL_FLOOR_GB = 1.0

/** Physics floor for an explicit "Load anyway": does loading `incomingWeightsGb`
 *  still leave the survival floor free, given what's available now? This is the
 *  only gate an override can't pass — a load that would take an uncatchable OOM
 *  kill. `availGb` is the real free RAM the caller measured. */
export function checkOverrideSurvival(opts: { availGb: number; incomingWeightsGb: number }): {
  fits: boolean
  freeAfterGb: number
} {
  const freeAfterGb = opts.availGb - opts.incomingWeightsGb
  return { fits: freeAfterGb >= OVERRIDE_SURVIVAL_FLOOR_GB, freeAfterGb }
}

export interface LoadAttempt {
  ctxSize: number
  /** 'auto': llama-server's `--fit` places the layers. */
  gpuLayers: number | 'auto'
  reason: string
}

/** Try GPU, then CPU at the selected context. Never reduce the selected value. */
export function loadAttempts(requestedCtx: number, gpuLayers: number | 'auto'): LoadAttempt[] {
  const out: LoadAttempt[] = [{ ctxSize: requestedCtx, gpuLayers, reason: 'requested' }]
  if (gpuLayers === 'auto' || gpuLayers > 0) {
    out.push({ ctxSize: requestedCtx, gpuLayers: 0, reason: 'CPU-only' })
  }
  return out
}

/** The context-size fallback ladder for a load that OOMs at the requested size:
 *  the values to retry, largest first, down to the 2048 floor. The runtime tries
 *  each until one loads (mobile's resolveSafeContext stepdown). Always 1k-aligned
 *  and strictly descending; ends at 2048. */
export function contextLadder(requested: number): number[] {
  const start = Math.max(2048, Math.floor(requested / 1024) * 1024)
  const rungs: number[] = []
  for (let c = start; c > 2048; c = Math.floor(c / 2 / 1024) * 1024) {
    rungs.push(c)
  }
  rungs.push(2048)
  return rungs
}

/** Pick the best chat/vision model that fits COMFORTABLY in RAM: prefer vision,
 *  then the largest whose weights are within `frac` of total RAM. Falls back to the
 *  smallest param-eligible model, then the smallest text model. null if none. */
export function chooseChatModel(
  models: SizingModel[],
  ramGb: number,
  maxParams: number,
  frac: number
): SizingModel | null {
  const weightBudget = ramGb * frac * 1e9
  const eligible = (m: SizingModel): boolean =>
    (m.kind === 'text' || m.kind === 'vision') &&
    (m.params ?? 999) <= maxParams &&
    (m.minRamGb ?? 0) <= ramGb
  const byPreference = (a: SizingModel, b: SizingModel): number =>
    Number(b.kind === 'vision') - Number(a.kind === 'vision') || (b.params ?? 0) - (a.params ?? 0)

  const comfy = models
    .filter((m) => eligible(m) && totalBytes(m) <= weightBudget)
    .sort(byPreference)
  return (
    comfy[0] ??
    models.filter(eligible).sort((a, b) => totalBytes(a) - totalBytes(b))[0] ??
    models.filter((m) => m.kind === 'text').sort((a, b) => totalBytes(a) - totalBytes(b))[0] ??
    null
  )
}
