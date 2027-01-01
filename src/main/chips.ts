// Which chip runs what is OGAI-E's to say. This only tells it where this app's engines are; what the person chose is in
// backend-preferences.ts.
import path from 'node:path'
import { ChipChoice } from 'ogai-e'
import { drivers } from './nvidia-driver'
import { nvidiaPrograms } from './ogai'
import { installedPerformancePackBin, performancePackStatus } from './performance-pack'
import { ogaiEngineDir } from './runtime-env'

export const chips = new ChipChoice(() => {
  const { phase } = performancePackStatus()
  const pack = installedPerformancePackBin()
  return {
    engineDir: ogaiEngineDir(),
    programs: nvidiaPrograms(),
    ...(pack ? { onnxCuda: path.join(pack, 'onnx-cuda') } : {}),
    pack: { offered: phase !== 'unavailable' && phase !== 'not-needed', installed: pack !== null }
  }
}, drivers)
