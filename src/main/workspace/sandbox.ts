// The OS sandbox for commands: writes only inside granted folders, temp and tool caches; the
// network only when allowed. macOS uses Seatbelt (sandbox-exec), Linux bubblewrap. Windows has
// no sandbox here yet, so every command there asks (Settings says so).

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

export type SandboxKind = 'seatbelt' | 'bubblewrap' | 'none'

export interface SandboxStatus {
  kind: SandboxKind
  available: boolean
  /** One plain line for Settings. */
  detail: string
}

let cached: Promise<SandboxStatus> | null = null

function probe(file: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000 }, (error) => resolve(!error))
  })
}

/** Checked once: is the platform's sandbox present and allowed to start? */
export function sandboxStatus(): Promise<SandboxStatus> {
  cached ??= (async (): Promise<SandboxStatus> => {
    if (process.platform === 'darwin') {
      const ok =
        existsSync('/usr/bin/sandbox-exec') &&
        (await probe('/usr/bin/sandbox-exec', [
          '-p',
          '(version 1)(allow default)',
          '/usr/bin/true'
        ]))
      return ok
        ? {
            kind: 'seatbelt',
            available: true,
            detail: 'Writes limited to your folders (macOS Seatbelt)'
          }
        : {
            kind: 'seatbelt',
            available: false,
            detail: 'macOS Seatbelt did not start, so every command asks'
          }
    }
    if (process.platform === 'linux') {
      const bwrap = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].find((p) =>
        existsSync(p)
      )
      if (!bwrap) {
        return {
          kind: 'bubblewrap',
          available: false,
          detail: 'Install bubblewrap (bwrap) to sandbox commands. Until then every command asks'
        }
      }
      const ok = await probe(bwrap, [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '/bin/true'
      ])
      return ok
        ? {
            kind: 'bubblewrap',
            available: true,
            detail: 'Writes limited to your folders (bubblewrap)'
          }
        : {
            kind: 'bubblewrap',
            available: false,
            detail: 'bubblewrap is blocked on this system, so every command asks'
          }
    }
    return {
      kind: 'none',
      available: false,
      detail: 'No command sandbox on Windows yet, so every command asks'
    }
  })()
  return cached
}

/** Tool caches a build or install writes to, outside the project. Only the cache folders
 *  themselves: never a folder holding programs on PATH, shell env files or build start-up
 *  scripts (~/.cargo/bin, ~/.cargo/env, ~/.gradle/init.d, ~/.m2/settings.xml), which a
 *  sandboxed write could plant to run later outside the sandbox. */
function cacheFolders(): string[] {
  const home = homedir()
  return [
    '.npm',
    '.cache',
    '.yarn/berry/cache',
    '.pnpm-store',
    '.local/share/pnpm/store',
    '.bun/install/cache',
    '.cargo/registry',
    '.cargo/git',
    'go/pkg/mod',
    '.gradle/caches',
    '.m2/repository',
    '.nuget/packages',
    'Library/Caches',
    '.node-gyp'
  ].map((p) => path.join(home, p))
}

/** Repositories in a granted folder: the folder itself and any up to three levels down
 *  (`/work/repo`), skipping dependency and build folders. */
// Deep enough for monorepos and vendored repositories; the visit cap keeps a huge folder fast.
const GIT_SCAN_DEPTH = 8
const GIT_SCAN_DIRS = 20_000

function gitDirs(folder: string, depth = GIT_SCAN_DEPTH): string[] {
  const found: string[] = []
  let visited = 0
  const walk = (dir: string, level: number): void => {
    if (++visited > GIT_SCAN_DIRS) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    if (names.includes('.git')) found.push(path.join(dir, '.git'))
    if (level >= depth) return
    for (const name of names) {
      // Hidden folders are scanned too (a repository can sit in .config/nvim).
      if (name === '.git' || name === 'node_modules') continue
      const child = path.join(dir, name)
      try {
        if (statSync(child).isDirectory()) walk(child, level + 1)
      } catch {
        // gone or unreadable
      }
    }
  }
  walk(folder, 0)
  return found
}

/** In each repository of a granted folder, the git files that make git run a command later
 *  (hooks, and config keys like core.hooksPath or core.fsmonitor): read-only in the sandbox. A
 *  missing hooks folder is made empty first, so a command cannot create it with a hook in it. */
function gitRunFiles(folders: readonly string[]): string[] {
  return folders.flatMap((f) =>
    gitDirs(f).flatMap((git) => {
      const hooks = path.join(git, 'hooks')
      try {
        if (statSync(git).isDirectory()) {
          if (!existsSync(hooks)) mkdirSync(hooks)
          // A missing config could be created by the command: an empty one is read-only instead.
          writeFileSync(path.join(git, 'config'), '', { flag: 'wx' })
        }
      } catch {
        // a .git file (worktree) or read-only: nothing to make
      }
      return [hooks, path.join(git, 'config')].filter((p) => existsSync(p))
    })
  )
}

function real(paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths.flatMap((p) => {
        try {
          return [realpathSync(p)]
        } catch {
          return []
        }
      })
    )
  ]
}

export interface SandboxPlan {
  file: string
  args: string[]
}

function seatbeltProfile(
  writable: string[],
  hidden: string[],
  readOnly: string[],
  network: boolean
): string {
  const quote = (p: string): string => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  const allow = writable.map((p) => `(subpath ${quote(p)})`).join(' ')
  const rules = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${allow} (subpath "/private/tmp") (subpath "/private/var/folders") (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    // Later rules win: git's run-later files stay read-only, never-look-in folders unreadable.
    ...readOnly.map((p) => `(deny file-write* (subpath ${quote(p)}))`),
    // Any repository, however deep or made during the run: its hooks and config stay as they are.
    '(deny file-write* (regex #"/\\.git/(hooks|config)(/|$)"))',
    ...hidden.map((p) => `(deny file-read* file-write* (subpath ${quote(p)}))`),
    // `open` and LaunchServices start apps outside the sandbox.
    '(deny process-exec (literal "/usr/bin/open"))',
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd"))',
    network ? '' : '(deny network-outbound (remote ip "*:*"))'
  ]
  return rules.join('\n')
}

/**
 * For Allow everything: no limits at all, except that the never-look-in folders stay hidden.
 * Null when there is nothing to hide or no sandbox to hide it with.
 */
export function hideBlockedOnly(
  status: SandboxStatus,
  shellFile: string,
  shellArgs: string[],
  blocked: readonly string[]
): SandboxPlan | null {
  if (!status.available) return null
  const hidden = real(blocked).filter((p) => {
    try {
      return statSync(p).isDirectory()
    } catch {
      return false
    }
  })
  if (!hidden.length) return null
  if (status.kind === 'seatbelt') {
    const quote = (p: string): string => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    const profile = [
      '(version 1)',
      '(allow default)',
      ...hidden.map((p) => `(deny file-read* file-write* (subpath ${quote(p)}))`)
    ].join('\n')
    return { file: '/usr/bin/sandbox-exec', args: ['-p', profile, shellFile, ...shellArgs] }
  }
  if (status.kind === 'bubblewrap') {
    const args = ['--bind', '/', '/', '--dev-bind', '/dev', '/dev', '--proc', '/proc']
    for (const p of hidden) args.push('--tmpfs', p)
    args.push(shellFile, ...shellArgs)
    return {
      file:
        ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].find((p) => existsSync(p)) ??
        'bwrap',
      args
    }
  }
  return null
}

/**
 * Wrap `shell -c command` in the sandbox. `folders` are the granted folders and `blocked` the
 * never-look-in folders. Returns null when no sandbox applies; the caller then asks first.
 */
export function wrapInSandbox(
  status: SandboxStatus,
  shellFile: string,
  shellArgs: string[],
  folders: readonly string[],
  network: boolean,
  blocked: readonly string[] = []
): SandboxPlan | null {
  if (!status.available) return null
  // Real paths: bubblewrap cannot bind onto a symlink (~/.gradle -> /data/... on some machines),
  // and Seatbelt matches the resolved path. A link inside the sandbox still resolves into them.
  const writable = real([...folders, tmpdir(), ...cacheFolders()])
  const readOnly = real(gitRunFiles(folders))
  // Only folders can be covered (bubblewrap mounts an empty folder over each).
  const hidden = real(blocked).filter((p) => {
    try {
      return statSync(p).isDirectory()
    } catch {
      return false
    }
  })
  if (status.kind === 'seatbelt') {
    return {
      file: '/usr/bin/sandbox-exec',
      args: ['-p', seatbeltProfile(writable, hidden, readOnly, network), shellFile, ...shellArgs]
    }
  }
  if (status.kind === 'bubblewrap') {
    const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--die-with-parent']
    for (const p of writable) args.push('--bind-try', p, p)
    for (const p of readOnly) args.push('--ro-bind-try', p, p)
    // Never-look-in folders show up empty; the session's sockets (D-Bus, systemd --user) would
    // let a command start processes outside the sandbox, so they are not there either.
    for (const p of hidden) args.push('--tmpfs', p)
    const runtime = process.env.XDG_RUNTIME_DIR
    if (runtime && existsSync(runtime)) args.push('--tmpfs', runtime)
    args.push('--unsetenv', 'DBUS_SESSION_BUS_ADDRESS')
    if (!network) args.push('--unshare-net')
    args.push(shellFile, ...shellArgs)
    return {
      file:
        ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].find((p) => existsSync(p)) ??
        'bwrap',
      args
    }
  }
  return null
}
