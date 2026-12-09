// Every change the assistant makes can be undone. File tools record how to reverse what they
// did (restore the old copy, remove what was created, move back what was moved) before doing
// it. A command in a folder small enough gets a snapshot in a private git store first, so its
// changes can be rolled back too. Records live in app data for seven days.

import { app, shell } from 'electron'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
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

interface SnapshotChange {
  kind: 'snapshot'
  id: string
  at: number
  folder: string
  gitDir: string
  commit: string
}

type Change = FileChange | SnapshotChange

const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const MAX_BACKUP_BYTES = 200 * 1024 * 1024
const MAX_SNAPSHOT_FILES = 20_000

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

function git(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { env, maxBuffer: 32 * 1024 * 1024, timeout: 120_000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    )
  })
}

async function countFiles(folder: string, limit: number): Promise<number> {
  let count = 0
  const stack = [folder]
  while (stack.length) {
    const dir = stack.pop()!
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue
      if (e.isDirectory()) stack.push(path.join(dir, e.name))
      else if (++count > limit) return count
    }
  }
  return count
}

/** Whether a command in `folder` can be undone: small enough to snapshot, with git installed. */
export async function canSnapshot(folder: string): Promise<boolean> {
  if ((await countFiles(folder, MAX_SNAPSHOT_FILES)) > MAX_SNAPSHOT_FILES) return false
  return new Promise((resolve) => execFile('git', ['--version'], (error) => resolve(!error)))
}

/**
 * Snapshot `folder` before a command runs, in a private git store (never the folder's own repo).
 * Null when the folder is too big, or git is not installed: the command's changes then cannot be
 * undone, and the approval card says so.
 */
export async function snapshotFolder(folder: string): Promise<string | null> {
  if ((await countFiles(folder, MAX_SNAPSHOT_FILES)) > MAX_SNAPSHOT_FILES) return null
  const gitDir = path.join(
    root(),
    'shadow',
    createHash('sha256').update(folder).digest('hex').slice(0, 16)
  )
  const env = {
    ...process.env,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: folder,
    GIT_AUTHOR_NAME: 'Off Grid AI',
    GIT_AUTHOR_EMAIL: 'undo@localhost',
    GIT_COMMITTER_NAME: 'Off Grid AI',
    GIT_COMMITTER_EMAIL: 'undo@localhost'
  }
  try {
    if (!(await exists(gitDir))) {
      await fs.mkdir(gitDir, { recursive: true })
      await git(['init', '--quiet'], env)
      await git(['config', 'core.autocrlf', 'false'], env)
    }
    await git(
      ['add', '--all', '--force', '--', '.', ':(exclude)node_modules', ':(exclude)**/node_modules'],
      env
    )
    await git(['commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'before command'], env)
    const commit = (await git(['rev-parse', 'HEAD'], env)).trim()
    const id = randomUUID()
    await save({ kind: 'snapshot', id, at: Date.now(), folder, gitDir, commit })
    return id
  } catch {
    return null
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

async function undoSnapshot(change: SnapshotChange): Promise<void> {
  const env = { ...process.env, GIT_DIR: change.gitDir, GIT_WORK_TREE: change.folder }
  await git(
    ['add', '--all', '--force', '--', '.', ':(exclude)node_modules', ':(exclude)**/node_modules'],
    env
  )
  const added = (
    await git(['diff', '--cached', '--name-only', '--diff-filter=A', change.commit], env)
  )
    .split('\n')
    .filter(Boolean)
  await git(['checkout', change.commit, '--', '.'], env)
  for (const rel of added) {
    const p = path.join(change.folder, rel)
    if (await exists(p)) await shell.trashItem(p)
  }
  await git(['reset', '--quiet', change.commit], env)
}

/** Undo one recorded change. Files created by it go to the Trash, never deleted for good. */
export async function undoChange(id: string): Promise<{ ok: boolean; detail?: string }> {
  const change = await load(id)
  if (!change) return { ok: false, detail: 'This change can no longer be undone.' }
  try {
    if (change.kind === 'files') await undoFiles(change)
    else await undoSnapshot(change)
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
