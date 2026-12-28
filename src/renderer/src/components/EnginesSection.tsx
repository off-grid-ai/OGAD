// Settings > Model > Engines on this computer: the OGAI-E engine report (the same one GET /v1/engines
// serves), read-only. Which engine does each job, on which chips, and why the rest cannot be used here.

import { useEffect, useState } from 'react'
import { backendReasonText, type BackendReason } from '@offgrid/models'
import type { EnginesReport } from '../../../shared/engines-report'

const RUNTIMES: Record<string, string> = {
  'llama.cpp': 'llama.cpp',
  onnxruntime: 'ONNX Runtime',
  'sd.cpp': 'stable-diffusion.cpp',
  'whisper.cpp': 'whisper.cpp',
  lemonade: 'Lemonade'
}
const JOBS: Record<string, string> = {
  chat: 'Chat',
  embed: 'Search index',
  rerank: 'Search ranking',
  image: 'Images',
  video: 'Video',
  stt: 'Speech to text',
  tts: 'Voice'
}
const DEVICES: Record<string, string> = {
  cuda: 'CUDA',
  vulkan: 'Vulkan',
  metal: 'Metal',
  cpu: 'CPU',
  ane: 'Neural Engine',
  directml: 'DirectML',
  webgpu: 'WebGPU',
  rocm: 'ROCm',
  'intel-npu': 'Intel NPU'
}
const KNOWN_REASONS = new Set([
  'needs-pack',
  'driver-too-old',
  'no-device',
  'not-installed',
  'failed-this-session',
  'probe-failed',
  'not-verified'
])

// Chips an OS never has: listing them as "not used here" is noise (Metal on Linux).
const NEVER_ON: Record<string, string[]> = {
  linux: ['metal', 'ane', 'directml'],
  win32: ['metal', 'ane'],
  darwin: ['cuda', 'rocm', 'directml']
}

const name = (map: Record<string, string>, key: string): string => map[key] ?? key

interface NotUsedRow {
  device: string
  reason: string
  jobs: string[]
  runtimes: string[]
}

/** One line per chip and reason: four runtimes that all need the same pack read as one line, not four. */
function groupNotUsed(pairs: EnginesReport['unavailable']): NotUsedRow[] {
  const rows = new Map<string, NotUsedRow>()
  for (const u of pairs) {
    const reason = reasonText(u.reason)
    const key = `${u.device}\u0000${reason}`
    const row = rows.get(key) ?? { device: u.device, reason, jobs: [], runtimes: [] }
    for (const t of u.types) if (!row.jobs.includes(t)) row.jobs.push(t)
    if (!row.runtimes.includes(u.runtime)) row.runtimes.push(u.runtime)
    rows.set(key, row)
  }
  return [...rows.values()]
}

function reasonText(reason: {
  code: string
  detail?: string
  have?: string
  need?: string
}): string {
  if (reason.detail) return reason.detail
  return KNOWN_REASONS.has(reason.code) ? backendReasonText(reason as BackendReason) : reason.code
}

export function EnginesSection(): React.ReactElement {
  const [report, setReport] = useState<EnginesReport | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const api = (window as unknown as { api?: { engines?: () => Promise<EnginesReport> } }).api
    if (typeof api?.engines !== 'function') return
    let live = true
    api
      .engines()
      .then((value) => live && setReport(value))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [])

  if (failed) return <p className="text-xs text-neutral-400">The engine list could not be read.</p>
  if (!report) return <p className="text-xs text-neutral-500">Checking this computer…</p>
  const rows = report.runtimes.filter((row) => row.devices.length > 0)
  const platform = (window as unknown as { api?: { platform?: string } }).api?.platform ?? ''
  const notUsed = groupNotUsed(
    report.unavailable.filter((u) => !(NEVER_ON[platform] ?? []).includes(u.device))
  )
  return (
    <div className="mb-4 space-y-3" data-testid="engines-section">
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="font-mono text-[11px] uppercase tracking-wide text-neutral-500">
            <th className="py-1 pr-3 font-normal">Engine</th>
            <th className="py-1 pr-3 font-normal">Does</th>
            <th className="py-1 font-normal">Runs on</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={`${row.runtime}-${row.types.join()}`}
              className="border-t border-neutral-800/70"
            >
              <td className="py-1.5 pr-3 text-neutral-200">{name(RUNTIMES, row.runtime)}</td>
              <td className="py-1.5 pr-3 text-neutral-300">
                {row.types.map((t) => name(JOBS, t)).join(', ')}
              </td>
              <td className="py-1.5 text-neutral-300">
                {row.devices.map((d) => name(DEVICES, d)).join(', ')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {notUsed.length > 0 ? (
        <div>
          <p className="mb-1 font-mono text-[11px] uppercase tracking-wide text-neutral-500">
            Not used here
          </p>
          <ul className="space-y-0.5 text-xs text-neutral-400">
            {notUsed.map((u) => (
              <li key={`${u.device}-${u.reason}`}>
                {name(DEVICES, u.device)} for {u.jobs.map((t) => name(JOBS, t)).join(', ')} (
                {u.runtimes.map((r) => name(RUNTIMES, r)).join(', ')}): {u.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
