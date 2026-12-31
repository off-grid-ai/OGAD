// The downloaded files of a Parakeet or Qwen3-ASR model, by the part each one is.
import fs from 'node:fs'
import path from 'node:path'
import { parakeetProgram } from 'ogai-e'
import { getActiveModal } from '../active-models'
import { modelReadDirectories } from '../model-paths'
import { ogaiEngineDir } from '../runtime-env'
import { modelsByEngine } from './classify'

type CatalogFile = { name: string; role?: string }
type Parts = Record<string, (file: CatalogFile) => boolean>

const onnx =
  (part: string) =>
  ({ name }: CatalogFile): boolean =>
    name.toLowerCase().includes(part) && /\.onnx$/i.test(name)

const PARTS: Record<'parakeet' | 'qwen3-asr', { main: (file: CatalogFile) => boolean } & Parts> = {
  parakeet: {
    main: onnx('encoder'),
    decoder: onnx('decoder'),
    joiner: onnx('joiner'),
    tokens: ({ name }) => /tokens.*\.txt$/i.test(name)
  },
  'qwen3-asr': {
    main: ({ role }) => role !== 'mmproj',
    mmproj: ({ role }) => role === 'mmproj'
  }
}

/** The person's pick when it is one of these, else the first one here with all its files in one folder. */
export function catalogSpeechModel(
  engine: 'parakeet' | 'qwen3-asr'
): { name: string; files: { main: string } & Record<string, string> } | null {
  const active = getActiveModal('transcription')
  const isActive = (entry: { id: string; files: CatalogFile[] }): boolean =>
    entry.id === active || entry.files.some(({ name }) => name === active)
  const entries = [...modelsByEngine(engine)].sort(
    (a, b) => Number(isActive(b)) - Number(isActive(a))
  )
  for (const entry of entries) {
    const parts = Object.entries(PARTS[engine]).map(
      ([part, is]) => [part, entry.files.find(is)?.name] as const
    )
    for (const dir of modelReadDirectories()) {
      const files = parts.flatMap(([part, name]) => {
        const file = name && path.join(dir, name)
        return file && fs.existsSync(file) ? [[part, file]] : []
      })
      if (files.length === parts.length)
        return { name: entry.id, files: Object.fromEntries(files) as { main: string } }
    }
  }
  return null
}

/** Whether this build's engines can hear with Parakeet models. */
export function parakeetInstalled(): boolean {
  const engines = ogaiEngineDir()
  return engines !== null && parakeetProgram(engines) !== undefined
}
