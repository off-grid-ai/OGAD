import type { EngineCandidate } from '@offgrid/models'

/** The OpenVINO build is the Intel NPU's engine: backend-facts.ts gives it the intel-npu backend. A
 *  candidate's id is its binary's full path, so it is matched by backend, not by folder name. */
export function npuEngineUsable(
  candidates: readonly Pick<EngineCandidate, 'id' | 'backend' | 'usable'>[]
): boolean {
  return candidates.some((candidate) => candidate.backend === 'intel-npu' && candidate.usable)
}
