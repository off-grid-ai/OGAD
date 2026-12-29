import type { HostEngines } from '@offgrid/models'

/** What GET /v1/engines and Settings > Engines show: the OGAI-E engine report for this machine. */
export interface EnginesReport {
  object: 'engines'
  device_class: HostEngines['inventory']['deviceClass']
  devices: HostEngines['inventory']['devices']
  runtimes: HostEngines['capabilities']
  unavailable: HostEngines['unavailable']
  plans: Record<
    string,
    {
      steps: { runtime: string; device: string; rank?: number; source?: string }[]
      rejected: unknown[]
    }
  >
}
