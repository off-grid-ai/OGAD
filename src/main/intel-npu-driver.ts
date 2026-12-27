// The Intel NPU ("Intel AI Boost") driver version on Windows. The OpenVINO build of llama.cpp runs on the NPU
// only at or above the shared policy's INTEL_NPU_DRIVER_FLOOR; below it, work stays on the GPU and says why.

import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Windows lists the NPU as a COMPUTEACCELERATOR device; its driver version is four numbers ("32.0.100.5600"). */
const QUERY =
  "Get-CimInstance Win32_PnPSignedDriver -Filter \"DeviceClass='COMPUTEACCELERATOR'\" | " +
  "Where-Object { $_.Manufacturer -match 'Intel' } | ForEach-Object { $_.DriverVersion }"

/** The first driver version in the query's output, or null when there is none (no Intel NPU). */
export function parseIntelNpuDriver(text: string): string | null {
  return /^\s*(\d+\.\d+\.\d+\.\d+)\s*$/m.exec(text)?.[1] ?? null
}

/** The installed Intel NPU driver version, or null with no Intel NPU (or off Windows). */
export async function readIntelNpuDriverVersion(
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  if (platform !== 'win32') return null
  const powershell = path.join(
    process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  try {
    const { stdout } = await execFileAsync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-Command', QUERY],
      { timeout: 15_000, windowsHide: true }
    )
    return parseIntelNpuDriver(stdout)
  } catch {
    return null
  }
}

let cached: string | null | undefined

/** The last read version (null until the first read finishes, or with no Intel NPU). */
export function cachedIntelNpuDriverVersion(): string | null {
  return cached ?? null
}

/** Read the driver again: at startup and on wake, beside the NVIDIA driver. */
export async function refreshIntelNpuDriverVersion(): Promise<string | null> {
  cached = await readIntelNpuDriverVersion().catch(() => null)
  return cached
}
