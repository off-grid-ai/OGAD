// Finds a program this app ships: the first path in a list of candidates that is on disk, over dev and packaged
// layouts.

import fs from 'fs'
import path from 'path'
import { binRoots, exe } from '../runtime-env'

/** First path in the list that exists on disk, or null. Swallows fs errors per
 *  candidate so a transient/unreadable path is treated as "not present" and skipped
 *  rather than thrown. Pure over the filesystem (no state). */
export function existing(paths: string[]): string | null {
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return p
    } catch {
      /* ignore — treat a bad/unreadable path as absent */
    }
  }
  return null
}

/** Resolve ffmpeg: bundled first, then common system locations. */
export function ffmpegBin(): string | null {
  return existing([
    ...binRoots().map((r) => path.join(r, exe('ffmpeg'))),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg'
  ])
}
