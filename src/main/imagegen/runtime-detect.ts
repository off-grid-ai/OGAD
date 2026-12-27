// Pure runtime/model predicates for image generation — no fs, no spawn, no
// electron. The I/O shell (imagegen.ts) reads the directory / platform and feeds
// the results in; these functions only decide.

// Re-export so callers get the mflux id check from a single place alongside the
// other runtime predicates (the concrete list lives in ../mflux).
export { isMfluxModelId } from '../mflux'

/** A Core ML picture model is a DIRECTORY that contains a compiled .mlmodelc resource.
 *  The caller passes the directory's entry names (fs.readdirSync result); this
 *  only inspects them. Core ML is macOS-only, so the caller gates on platform
 *  before treating a dir as Core ML. A folder with ANEMLL's meta.yaml at its top
 *  is a chat model for the Neural Engine, not a picture model. */
export function hasMlmodelc(entries: string[]): boolean {
  return !entries.includes('meta.yaml') && entries.some((f) => /\.mlmodelc$/i.test(f))
}

export { isQuantizedModel, isQwenImage21Model, isZImageModel } from '@offgrid/models'
