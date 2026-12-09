// Every file change the assistant makes can be undone exactly: file tools record how to reverse
// what they did (restore the old copy, remove what was created, move back what was moved) before
// doing it. Commands have no Undo: a folder rollback would also throw away work done since.
// Records live in app data for seven days.

import { app, shell } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

// `after`: the written file's fingerprint, so Undo never replaces edits made since.
type ReverseStep =
  | { kind: 'restore'; path: string; backup: string; after?: string }
  | { kind: 'remove'; path: string; after?: string }
  | { kind: 'move'; from: string; to: string }
  | { kind: 'rmdir'; path: string }

interface FileChange {
  kind: 'files'
  id: string
  at: number
  steps: ReverseStep[]
}

type Change = FileChange

const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const MAX_BACKUP_BYTES = 200 * 1024 * 1024

function root(): string {
  return path.join(app.getPath('userData'), 'workspace')
}
function changeDir(id: string): string {
  return path.join(root(), 'changes', id)
}

async function save(change: Change): Promise<void> {
  await fs.mkdir(changeDir(change.id), { recursive: true })
  await fs.writeFile(path.join(changeDir(change.id), 'change.json'), JSON.stringify(change))
}

async function load(id: string): Promise<Change | null> {
  if (!/^[a-f0-9-]{36}$/.test(id)) return null
  try {
    return JSON.parse(await fs.readFile(path.join(changeDir(id), 'change.json'), 'utf8')) as Change
  } catch {
    return null
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p)
    return true
  } catch {
    return false
  }
}

/** Collects the reverse of a file operation while it happens. */
export class ChangeRecorder {
  readonly id = randomUUID()
  private readonly steps: ReverseStep[] = []
  private backups = 0

  /** Before overwriting or editing `file`: keep its old copy, or note it did not exist. */
  async beforeWrite(file: string): Promise<void> {
    if (!(await exists(file))) {
      this.steps.push({ kind: 'remove', path: file })
      return
    }
    const stat = await fs.stat(file)
    if (stat.size > MAX_BACKUP_BYTES)
      throw new Error('This file is too big to keep an undo copy of.')
    const backup = path.join(changeDir(this.id), `b${this.backups++}`)
    await fs.mkdir(changeDir(this.id), { recursive: true })
    await fs.copyFile(file, backup)
    this.steps.push({ kind: 'restore', path: file, backup })
  }

  created(target: string): void {
    this.steps.push({ kind: 'remove', path: target })
  }

  /** A cross-disk copy finished and became a move: drop its "take the copy away" step. */
  settled(target: string): void {
    const at = this.steps.findLastIndex((s) => s.kind === 'remove' && s.path === target)
    if (at >= 0) this.steps.splice(at, 1)
  }

  moved(from: string, to: string): void {
    this.steps.push({ kind: 'move', from, to })
  }

  madeFolder(folder: string): void {
    this.steps.push({ kind: 'rmdir', path: folder })
  }

  /** After writing `file`: what it holds now, checked again before Undo puts the old one back. */
  wrote(file: string, hash: string): void {
    const step = [...this.steps]
      .reverse()
      .find((s) => (s.kind === 'restore' || s.kind === 'remove') && s.path === file)
    if (step && (step.kind === 'restore' || step.kind === 'remove')) step.after = hash
  }

  /** Reverse what was done so far: a batch that failed part way leaves nothing half done. */
  /** Reverse what was done so far. When that fails part way, what is left is kept as an Undo
   *  record (its id is returned) so nothing is lost and Undo can finish it. */
  async rollback(): Promise<string | null> {
    let left: ReverseStep[] = this.steps
    try {
      await undoSteps(this.steps, async (remaining) => {
        left = remaining
      })
    } catch {
      await save({ kind: 'files', id: this.id, at: Date.now(), steps: left })
      return this.id
    }
    await fs.rm(changeDir(this.id), { recursive: true, force: true })
    return null
  }

  get undoable(): boolean {
    return this.steps.length > 0
  }

  async commit(): Promise<string> {
    await save({ kind: 'files', id: this.id, at: Date.now(), steps: this.steps })
    return this.id
  }
}

async function fileHash(p: string): Promise<string | null> {
  try {
    return createHash('sha256')
      .update(await fs.readFile(p))
      .digest('hex')
  } catch (error) {
    // Only a file that is gone counts as "nothing there". One that can't be read might hold
    // later edits, so Undo stops rather than overwrite it.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`${p} could not be read, so it was not undone. Your file is kept.`)
  }
}

/** Undo `steps` last first. After each one, `progress` gets what is left, so a retry after a
 *  failure resumes there instead of redoing what is already back. */
async function undoSteps(
  steps: ReverseStep[],
  progress: (left: ReverseStep[]) => Promise<void>
): Promise<void> {
  const left = [...steps]
  while (left.length) {
    const step = left.at(-1)!
    if ((step.kind === 'restore' || step.kind === 'remove') && step.after) {
      const now = await fileHash(step.path)
      if (now !== null && now !== step.after)
        throw new Error(
          `${step.path} was changed after the assistant wrote it, so it was not undone. Your edits are kept.`
        )
    }
    if (step.kind === 'restore') {
      await fs.mkdir(path.dirname(step.path), { recursive: true })
      await fs.copyFile(step.backup, step.path)
    } else if (step.kind === 'remove') {
      if (await exists(step.path)) await shell.trashItem(step.path)
    } else if (step.kind === 'move') {
      if (await exists(step.from))
        throw new Error(`${step.from} exists again, so it was not moved back.`)
      await fs.mkdir(path.dirname(step.from), { recursive: true })
      await fs.rename(step.to, step.from).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EXDEV') throw error
        // Moved across disks: copy it back, then the copy there goes to the Trash.
        await fs.cp(step.to, step.from, {
          recursive: true,
          errorOnExist: true,
          force: false,
          preserveTimestamps: true
        })
        await shell.trashItem(step.to)
      })
    } else {
      await fs.rmdir(step.path).catch(() => undefined) // only when still empty
    }
    left.pop()
    await progress(left)
  }
}

async function undoFiles(change: FileChange): Promise<void> {
  await undoSteps(change.steps, (left) => save({ ...change, steps: left }))
}

/** Undo one recorded change. Files created by it go to the Trash, never deleted for good. */
export async function undoChange(id: string): Promise<{ ok: boolean; detail?: string }> {
  const change = await load(id)
  if (!change) return { ok: false, detail: 'This change can no longer be undone.' }
  try {
    // Older command records (folder snapshots) are no longer undone.
    if ((change as { kind: string }).kind !== 'files')
      return { ok: false, detail: 'Commands cannot be undone.' }
    await undoFiles(change)
    await fs.rm(changeDir(id), { recursive: true, force: true })
    return { ok: true }
  } catch (error) {
    return { ok: false, detail: (error as Error).message }
  }
}

/** Drop undo records older than seven days. Runs at startup. */
export async function pruneChanges(): Promise<void> {
  const dir = path.join(root(), 'changes')
  let ids: string[] = []
  try {
    ids = await fs.readdir(dir)
  } catch {
    return
  }
  const cutoff = Date.now() - KEEP_MS
  for (const id of ids) {
    const change = await load(id)
    if (!change || change.at < cutoff)
      await fs.rm(path.join(dir, id), { recursive: true, force: true })
  }
}

/** Where undo records live: write-protected from the assistant's own tools. */
export function workspaceDataFolder(): string {
  return root()
}
