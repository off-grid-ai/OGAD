import { engineRanOn, reportedDevice } from '@offgrid/models'

/** The names the reply label uses for a planned device. */
const ACCELERATOR_NAMES: Partial<Record<string, string>> = {
  cuda: 'CUDA',
  vulkan: 'Vulkan',
  metal: 'Metal',
  'intel-npu': 'Intel NPU',
  cpu: 'CPU'
}

/**
 * OGAI-E: the backend label a chat reply carries. When the engine ran somewhere other than the backend ladder
 * planned first, the label says so ("Vulkan, planned CUDA"); it is stored and synced with the message, so a
 * fallback is never silent. Unknown or unmapped backends claim nothing beyond what ran.
 */
export function ranOnLabel(ran: string | null, plannedBackend: string | undefined): string | null {
  if (!ran || !plannedBackend) return ran
  const planned = reportedDevice(plannedBackend)
  if (!planned) return ran
  const record = engineRanOn({ runtime: 'llama.cpp', device: planned }, ran)
  if (!record.fallback_from.length || record.device === 'unknown') return ran
  return `${ran}, planned ${ACCELERATOR_NAMES[planned] ?? planned}`
}
