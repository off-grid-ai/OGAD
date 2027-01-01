// The file work behind the assistant's tools: list, find, search, read, and the dry run plus
// the real run of every change. No policy here; the tool extension decides what may run.

import { shell } from 'electron'
import { createHash } from 'node:crypto'
import {
  constants as fsConstants,
  promises as fs,
  realpathSync,
  type Dirent,
  type Stats
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  SKIPPED_FOLDERS,
  applyEdits,
  displayPath,
  expandHome,
  isWithin,
  matchGlob,
  type ManageOperation,
  type TextEdit
} from '@offgrid/workspace'
import { documentExtractor } from '../documents/extract'
import type { ChangeRecorder } from './changes'

export const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32'
const MAX_READ_CHARS = 60_000
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024

export function shown(p: string): string {
  return displayPath(p, homedir(), path, CASE_INSENSITIVE)
}

/**
 * A path as the model wrote it, made absolute and real: `~` expanded, relative paths taken from
 * `base`, symlinks resolved. A path that does not exist yet resolves through its nearest existing
 * folder, so a new file under a symlinked folder is still checked where it really lands.
 */
export function resolveReal(raw: string, base: string): string {
  const absolute = path.resolve(base, expandHome(raw, homedir(), path))
  let probe = absolute
  const rest: string[] = []
  for (;;) {
    try {
      return path.join(realpathSync(probe), ...rest)
    } catch {
      const parent = path.dirname(probe)
      if (parent === probe) return absolute
      rest.unshift(path.basename(probe))
      probe = parent
    }
  }
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function date(ms: number): string {
  return new Date(ms).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  })
}

export async function statOrNull(p: string): Promise<Stats | null> {
  try {
    return await fs.stat(p)
  } catch {
    return null
  }
}

/** True only when nothing is at `p`. A path the system will not let us look at is not missing. */
export async function isMissing(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return false
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }
}

export async function listFolder(
  dir: string,
  depth: number,
  isBlocked: (p: string) => boolean
): Promise<string> {
  const lines: string[] = []
  let total = 0
  const limit = 300
  async function walk(d: string, level: number, indent: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await fs.readdir(d, { withFileTypes: true })
    } catch (error) {
      lines.push(`${indent}(could not open: ${(error as NodeJS.ErrnoException).code ?? 'error'})`)
      return
    }
    entries.sort(
      (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name)
    )
    for (const e of entries) {
      total++
      if (lines.length >= limit) continue
      const p = path.join(d, e.name)
      // A never-look-in folder inside a shared one is not shown, nor anything in it.
      if (isBlocked(p)) {
        total--
        continue
      }
      if (e.isDirectory()) {
        lines.push(`${indent}${e.name}/`)
        if (level < depth && !SKIPPED_FOLDERS.includes(e.name))
          await walk(p, level + 1, `${indent}  `)
      } else {
        const st = await statOrNull(p)
        lines.push(
          `${indent}${e.name}  ${st ? `${size(st.size)}  ${date(st.mtimeMs)}` : ''}`.trimEnd()
        )
      }
    }
  }
  await walk(dir, 1, '')
  if (!lines.length) return `${shown(dir)} is empty.`
  const more = total > lines.length ? `\n… ${total - lines.length} more not shown` : ''
  return `${shown(dir)}\n${lines.join('\n')}${more}`
}

interface WalkOptions {
  /** Called for each file; return false to stop the walk. */
  onFile: (file: string, rel: string, entry: Dirent) => Promise<boolean> | boolean
  includeSkipped?: boolean
  isBlocked: (p: string) => boolean
}

/** Where `p` really is now, when that is still inside `root` and not a never-look-in folder. A
 *  folder or file swapped for a symlink after it was listed is caught here, before it is opened. */
async function stillInside(
  p: string,
  root: string,
  isBlocked: (p: string) => boolean
): Promise<boolean> {
  try {
    const real = await fs.realpath(p)
    return isWithin(path, root, real, CASE_INSENSITIVE) && !isBlocked(real)
  } catch {
    return false
  }
}

async function walkFiles(rootDir: string, options: WalkOptions): Promise<void> {
  const rootReal = await fs.realpath(rootDir).catch(() => rootDir)
  const stack = [rootDir]
  let visited = 0
  while (stack.length) {
    const dir = stack.pop()!
    if (!(await stillInside(dir, rootReal, options.isBlocked))) continue
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (++visited > 200_000) return
      const p = path.join(dir, e.name)
      if (options.isBlocked(p)) continue
      if (e.isDirectory()) {
        if (!options.includeSkipped && SKIPPED_FOLDERS.includes(e.name)) continue
        stack.push(p)
      } else if (e.isFile()) {
        if (!(await stillInside(p, rootReal, options.isBlocked))) continue
        if ((await options.onFile(p, path.relative(rootDir, p), e)) === false) return
      }
    }
  }
}

export async function findFiles(
  roots: readonly string[],
  pattern: string,
  withinDays: number | undefined,
  isBlocked: (p: string) => boolean
): Promise<string> {
  const limit = 200
  const found: { p: string; st: Stats }[] = []
  const since = withinDays ? Date.now() - withinDays * 86_400_000 : 0
  const includeSkipped = SKIPPED_FOLDERS.some((s) => pattern.includes(s))
  for (const r of roots) {
    await walkFiles(r, {
      includeSkipped,
      isBlocked,
      onFile: async (file, rel) => {
        if (!matchGlob(pattern, rel, CASE_INSENSITIVE)) return true
        const st = await statOrNull(file)
        if (!st || st.mtimeMs < since) return true
        found.push({ p: file, st })
        return found.length < limit
      }
    })
  }
  if (!found.length) return `No files match ${pattern} in ${roots.map(shown).join(', ')}.`
  found.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
  const rows = found.map(({ p, st }) => `${shown(p)}  ${size(st.size)}  ${date(st.mtimeMs)}`)
  const capped =
    found.length >= limit ? `\n(first ${limit} shown; narrow the pattern for more)` : ''
  return `Found ${found.length} file${found.length === 1 ? '' : 's'}:\n${rows.join('\n')}${capped}`
}

/** A group holding a quantifier or an alternation, itself quantified: the shape that backtracks
 *  exponentially. Group prefixes ("(?:", "(?=", "(?<name>") are read as plain "(" first. */
export function nestedRepeat(pattern: string): boolean {
  const plain = pattern.replace(/\(\?(?:<[=!]|<[^>]*>|[:=!])/g, '(')
  // One pass over the innermost groups; a regex for this would itself backtrack.
  let open = false
  let repeats = false
  for (let i = 0; i < plain.length; i += 1) {
    const char = plain[i]
    if (char === '\\') {
      i += 1
    } else if (char === '(') {
      open = true
      repeats = false
    } else if (char === ')') {
      if (open && repeats && quantifierAt(plain, i + 1)) return true
      open = false
    } else if (open && '+*?}|'.includes(char ?? '')) {
      repeats = true
    }
  }
  return false
}

/** Whether a quantifier (+ * ? or {n) starts at `from`, after any spaces. */
function quantifierAt(text: string, from: number): boolean {
  let at = from
  while (at < text.length && /\s/.test(text[at] ?? '')) at += 1
  const char = text[at]
  return (
    char === '+' || char === '*' || char === '?' || (char === '{' && /\d/.test(text[at + 1] ?? ''))
  )
}

export async function searchText(
  roots: readonly string[],
  query: string,
  options: { regex?: boolean; filePattern?: string },
  isBlocked: (p: string) => boolean
): Promise<string> {
  // JavaScript's regular expressions backtrack, and this runs on the main process: a pattern with a
  // repeated group that itself repeats, is optional or alternates ("(a+)+", "(a?){30}", "(a|a)*")
  // is refused, and each line is cut to 1,000 characters before a regular expression sees it.
  if (options.regex && nestedRepeat(query))
    return 'Error: that regular expression repeats a group that itself repeats or has alternatives; write it without the nested repeat.'
  const lineCap = options.regex ? 1000 : Infinity
  let re: RegExp
  try {
    re = options.regex
      ? new RegExp(query, 'i')
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  } catch (error) {
    return `Error: that regular expression is not valid (${(error as Error).message}).`
  }
  const limit = 200
  const hits: string[] = []
  let files = 0
  const scan = async (file: string): Promise<boolean> => {
    const st = await statOrNull(file)
    if (!st || st.size > MAX_SEARCH_FILE_BYTES) return true
    let text: string
    try {
      const buf = await fs.readFile(file)
      if (buf.subarray(0, 8000).includes(0)) return true // binary
      text = buf.toString('utf8')
    } catch {
      return true
    }
    let inFile = 0
    const lines = text.split('\n')
    for (let i = 0; i < lines.length && inFile < 20; i++) {
      if (re.test(lines[i]!.length > lineCap ? lines[i]!.slice(0, lineCap) : lines[i]!)) {
        if (inFile === 0) files++
        inFile++
        hits.push(`${shown(file)}:${i + 1}: ${lines[i]!.trim().slice(0, 300)}`)
        if (hits.length >= limit) return false
      }
    }
    return true
  }
  for (const r of roots) {
    const st = await statOrNull(r)
    if (st?.isFile()) {
      await scan(r)
      continue
    }
    await walkFiles(r, {
      isBlocked,
      onFile: (file, rel) =>
        options.filePattern && !matchGlob(options.filePattern, rel, CASE_INSENSITIVE)
          ? true
          : scan(file)
    })
    if (hits.length >= limit) break
  }
  if (!hits.length) return `No matches for "${query}".`
  const capped = hits.length >= limit ? `\n(first ${limit} matches shown)` : ''
  return `${hits.length} match${hits.length === 1 ? '' : 'es'} in ${files} file${files === 1 ? '' : 's'}:\n${hits.join('\n')}${capped}`
}

const DOCUMENT_KINDS: Record<string, string> = { '.pdf': 'pdf', '.docx': 'docx' }

export async function readFile(
  file: string,
  startLine?: number,
  endLine?: number
): Promise<string> {
  const st = await statOrNull(file)
  if (!st) return `Error: ${shown(file)} does not exist.`
  if (st.isDirectory()) return `Error: ${shown(file)} is a folder. Use list_folder.`
  const kind = DOCUMENT_KINDS[path.extname(file).toLowerCase()]
  if (kind) {
    const pages: string[] = []
    await documentExtractor.extract(
      { id: file, name: path.basename(file), kind, path: file },
      { onPages: (batch) => pages.push(...batch.map((p) => `[page ${p.page}]\n${p.text}`)) }
    )
    const text = pages.join('\n\n')
    return text.length > MAX_READ_CHARS
      ? `${text.slice(0, MAX_READ_CHARS)}\n… ${text.length - MAX_READ_CHARS} more characters; ask for later pages by line range`
      : text || `${shown(file)} has no text layer.`
  }
  const buf = await fs.readFile(file)
  if (buf.subarray(0, 8000).includes(0)) {
    return `${shown(file)} is a binary file (${size(st.size)}). It cannot be read as text.`
  }
  const lines = buf.toString('utf8').split('\n')
  const from = Math.max(1, startLine ?? 1)
  const to = Math.min(lines.length, endLine ?? from + 399)
  let out = ''
  for (let i = from; i <= to; i++) {
    const line = `${String(i).padStart(5)}  ${lines[i - 1]}\n`
    if (out.length + line.length > MAX_READ_CHARS) {
      return `${out}… stopped at line ${i - 1} of ${lines.length}; read on with startLine ${i}`
    }
    out += line
  }
  const more =
    to < lines.length ? `… ${lines.length - to} more lines; read on with startLine ${to + 1}` : ''
  return `${shown(file)} (${lines.length} lines)\n${out}${more}`
}

/** A fingerprint of a file's text, or null when the file does not exist. */
export function textHash(text: string | null): string | null {
  return text === null ? null : createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The fingerprint of the file as it is now. */
export async function currentHash(file: string): Promise<string | null> {
  try {
    return textHash(await fs.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

export interface WritePlan {
  file: string
  before: string
  after: string
  created: boolean
}

/** The write's before and after, without writing: what the approval card shows. */
export async function planWrite(
  file: string,
  content: string | undefined,
  edits: readonly TextEdit[] | undefined
): Promise<WritePlan | { error: string }> {
  const st = await statOrNull(file)
  if (st?.isDirectory()) return { error: `${shown(file)} is a folder.` }
  let before = ''
  if (st) {
    const buf = await fs.readFile(file)
    if (buf.subarray(0, 8000).includes(0))
      return { error: `${shown(file)} is a binary file; only text files can be written.` }
    before = buf.toString('utf8')
  }
  if (edits?.length) {
    if (!st)
      return {
        error: `${shown(file)} does not exist, so there is nothing to edit. Give content to create it.`
      }
    const applied = applyEdits(before, edits)
    if (!applied.ok) return { error: applied.error }
    return { file, before, after: applied.text, created: false }
  }
  if (typeof content !== 'string') return { error: 'Give content (the whole file) or edits.' }
  return { file, before, after: content, created: !st }
}

/** Write an approved plan. `expected` is the file's fingerprint when it was approved: a file
 *  changed since (by the user, while the question was open or queued) is never written over. */
export async function runWrite(
  plan: WritePlan,
  recorder: ChangeRecorder,
  expected?: string | null
): Promise<void> {
  if (expected !== undefined && (await currentHash(plan.file)) !== expected)
    throw new Error(
      `${shown(plan.file)} changed after this was approved, so nothing was written. Read it again and redo the edit.`
    )
  await recorder.beforeWrite(plan.file)
  const dir = path.dirname(plan.file)
  if (!(await statOrNull(dir))) {
    await fs.mkdir(dir, { recursive: true })
    recorder.madeFolder(dir)
  }
  await fs.writeFile(plan.file, plan.after, 'utf8')
  recorder.wrote(plan.file, textHash(plan.after)!)
}

export interface ManagePlan {
  operation: ManageOperation
  /** [from, to] for copy, move and rename; [path] for mkdir and trash. */
  items: { from: string; to?: string }[]
}

/** Check a file operation before it runs: sources exist, nothing gets overwritten. */
export async function planManage(
  operation: ManageOperation,
  sources: readonly string[],
  destination: string | undefined,
  newName: string | undefined,
  blocked: readonly string[] = []
): Promise<ManagePlan | { error: string }> {
  const items: ManagePlan['items'] = []
  // Copying or moving a folder that holds a never-look-in folder would carry the private files
  // somewhere they can be read.
  if (operation === 'copy' || operation === 'move' || operation === 'rename') {
    for (const p of sources) {
      const inside = blocked.find((b) => isWithin(path, p, b, CASE_INSENSITIVE))
      if (inside)
        return {
          error: `${shown(p)} holds ${shown(inside)}, a folder the user keeps private, so it is not ${operation === 'copy' ? 'copied' : 'moved'}.`
        }
    }
  }
  if (operation === 'mkdir') {
    for (const p of sources) {
      if (await statOrNull(p)) return { error: `${shown(p)} already exists.` }
      items.push({ from: p })
    }
    return { operation, items }
  }
  for (const p of sources) {
    if (!(await statOrNull(p))) return { error: `${shown(p)} does not exist.` }
  }
  if (operation === 'trash') return { operation, items: sources.map((from) => ({ from })) }
  if (operation === 'rename') {
    if (sources.length !== 1 || !newName) return { error: 'Rename takes one path and a newName.' }
    if (/[\\/]/.test(newName))
      return { error: 'newName is a name, not a path. Use move to change folders.' }
    const to = path.join(path.dirname(sources[0]!), newName)
    if (await statOrNull(to))
      return { error: `${shown(to)} already exists; nothing is overwritten.` }
    return { operation, items: [{ from: sources[0]!, to }] }
  }
  if (!destination) return { error: `${operation} needs a destination folder.` }
  const destStat = await statOrNull(destination)
  if (destStat && !destStat.isDirectory())
    return { error: `${shown(destination)} is a file, not a folder.` }
  const taken = new Set<string>()
  for (const from of sources) {
    const to = path.join(destination, path.basename(from))
    const key = CASE_INSENSITIVE ? to.toLowerCase() : to
    if (taken.has(key))
      return { error: `Two of these are named ${path.basename(from)}; nothing is overwritten.` }
    taken.add(key)
    if (await statOrNull(to))
      return { error: `${shown(to)} already exists; nothing is overwritten.` }
    items.push({ from, to })
  }
  return { operation, items }
}

/**
 * Move without ever replacing what is at `to`, even if it appears after the last check: a file is
 * hard-linked to its new name (refused if the name is taken) and then unlinked; a folder claims
 * its new name as an empty folder first, which rename() only replaces while it is still empty.
 * Where hard links or that rename are not supported (FAT drives, Windows), a plain rename after
 * the existence check is the fallback.
 */
async function moveNoReplace(from: string, to: string): Promise<void> {
  const stat = await fs.lstat(from)
  const taken = (): Error => new Error(`${shown(to)} appeared meanwhile; nothing is overwritten.`)
  if (!stat.isDirectory()) {
    try {
      await fs.link(from, to)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') throw taken()
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw error
      // No hard links here (FAT drives): copy with "fail if it exists", then remove the original.
      try {
        await fs.copyFile(from, to, fsConstants.COPYFILE_EXCL)
        await fs.utimes(to, stat.atime, stat.mtime)
      } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') throw taken()
        throw copyError
      }
    }
    await fs.unlink(from)
    return
  }
  try {
    await fs.mkdir(to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw taken()
    throw error
  }
  try {
    await fs.rename(from, to)
  } catch (error) {
    await fs.rmdir(to).catch(() => undefined) // ours, and only while still empty
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOTEMPTY' || code === 'EEXIST') throw taken()
    if (code !== 'EPERM' && code !== 'EACCES') throw error
    if (await statOrNull(to)) throw taken()
    await fs.rename(from, to)
  }
}

export async function runManage(
  plan: ManagePlan,
  destination: string | undefined,
  recorder: ChangeRecorder
): Promise<void> {
  if (
    destination &&
    (plan.operation === 'copy' || plan.operation === 'move') &&
    !(await statOrNull(destination))
  ) {
    await fs.mkdir(destination, { recursive: true })
    recorder.madeFolder(destination)
  }
  for (const item of plan.items) {
    if (plan.operation === 'mkdir') {
      await fs.mkdir(item.from, { recursive: true })
      recorder.madeFolder(item.from)
    } else if (plan.operation === 'trash') {
      await shell.trashItem(item.from)
    } else if (plan.operation === 'copy') {
      // Recorded first, so a copy that fails half way is cleaned up with the rest.
      if (await statOrNull(item.to!))
        throw new Error(`${shown(item.to!)} appeared meanwhile; nothing is overwritten.`)
      recorder.created(item.to!)
      await fs.cp(item.from, item.to!, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true
      })
    } else {
      // rename() replaces a file already at the destination: check it is still free.
      if (await statOrNull(item.to!))
        throw new Error(`${shown(item.to!)} appeared meanwhile; nothing is overwritten.`)
      try {
        await moveNoReplace(item.from, item.to!)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        // Another disk: copy, then put the original in the Trash. The copy is recorded before it
        // starts, so a copy cut short is taken away again.
        recorder.created(item.to!)
        await fs.cp(item.from, item.to!, {
          recursive: true,
          errorOnExist: true,
          force: false,
          preserveTimestamps: true
        })
        await shell.trashItem(item.from)
        recorder.settled(item.to!)
      }
      recorder.moved(item.from, item.to!)
    }
  }
}
