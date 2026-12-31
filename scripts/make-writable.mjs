import fs from 'node:fs'
import path from 'node:path'

const OWNER_WRITE = 0o200

/**
 * Let the owner write to every file in the packaged Mac app. macOS clears the download mark from
 * each file before it swaps an update in, and one read-only file makes it keep the old app.
 */
export function makeMacAppWritable(context) {
  if (context.electronPlatformName !== 'darwin') return
  const pending = [context.appOutDir]
  while (pending.length) {
    const directory = pending.pop()
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isFile()) continue
      const entryPath = path.join(directory, entry.name)
      const { mode } = fs.statSync(entryPath)
      if (!(mode & OWNER_WRITE)) fs.chmodSync(entryPath, (mode & 0o777) | OWNER_WRITE)
      if (entry.isDirectory()) pending.push(entryPath)
    }
  }
}
