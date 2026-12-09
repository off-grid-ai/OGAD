// Every file change the assistant makes can be undone exactly: file tools record how to reverse
// what they did (restore the old copy, remove what was created, move back what was moved) before
// doing it. Commands have no Undo: a folder rollback would also throw away work done since.
// Records live in app data for seven days.

import { app, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

type ReverseStep =
  | { kind: 'restore'; path: string; backup: string }
  | { kind: 'remove'; path: string }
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

  moved(from: string, to: string): void {
    this.steps.push({ kind: 'move', from, to })
  }

  madeFolder(folder: string): void {
    this.steps.push({ kind: 'rmdir', path: folder })
  }

  get undoable(): boolean {
    return this.steps.length > 0
  }

  async commit(): Promise<string> {
    await save({ kind: 'files', id: this.id, at: Date.now(), steps: this.steps })
    return this.id
  }
}

async function undoFiles(change: FileChange): Promise<void> {
  for (const step of [...change.steps].reverse()) {
    if (step.kind === 'restore') {
      await fs.mkdir(path.dirname(step.path), { recursive: true })
      await fs.copyFile(step.backup, step.path)
    } else if (step.kind === 'remove') {
      if (await exists(step.path)) await shell.trashItem(step.path)
    } else if (step.kind === 'move') {
      if (await exists(step.from))
        throw new Error(`${step.from} exists again, so it was not moved back.`)
      await fs.mkdir(path.dirname(step.from), { recursive: true })
      await fs.rename(step.to, step.from)
    } else {
      await fs.rmdir(step.path).catch(() => undefined) // only when still empty
    }
  }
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
