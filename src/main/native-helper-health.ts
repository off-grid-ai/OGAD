import { chipsFor, readEngineFolder } from 'ogai-e'
import type { SystemHealthComponentContract } from '../shared/ipc-contracts'
import { ffmpegBin } from './transcription/bin-resolution'
import { ogaiEngineDir } from './runtime-env'

interface NativeHelperOwner {
  id: string
  label: string
  resolve: () => string | null
}

/** The engines with Whisper among them, for any chip. Every other listener falls back to it. */
function whisperEngine(): string | null {
  const dir = ogaiEngineDir()
  try {
    return dir && chipsFor(readEngineFolder(dir), 'whisper').length ? dir : null
  } catch {
    // Not a folder of engines.
    return null
  }
}

// One-shot helpers are installed, not running. Each entry delegates to the same
// resolver used at the production spawn site; this registry only gives those
// runtime facts a stable System Health identity and label.
const NATIVE_HELPERS: readonly NativeHelperOwner[] = [
  { id: 'helper-ffmpeg', label: 'Audio decoder (ffmpeg)', resolve: ffmpegBin },
  {
    id: 'helper-whisper',
    label: 'Transcription helper',
    resolve: whisperEngine
  }
]

export function getNativeHelperHealth(): SystemHealthComponentContract[] {
  return NATIVE_HELPERS.map((helper) => {
    const installed = helper.resolve() !== null
    return {
      id: helper.id,
      label: helper.label,
      status: installed ? 'installed' : 'not_installed',
      detail: installed ? 'Available on this device' : 'Bundled helper unavailable'
    }
  })
}
