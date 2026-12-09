// Files and terminal settings: the folders the assistant may use, when it asks, and what it
// never sees. The shape and its normalizer live in @offgrid/workspace; this module stores them.

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  WORKSPACE_SETTINGS_KEY,
  foldersForChat,
  normalizeCommandRules,
  normalizeWorkspaceSettings,
  type FileRule,
  type HomeLayout,
  type WorkspaceSettings
} from '@offgrid/workspace'
import { getSetting, saveSetting } from '../database'

type Listener = (settings: WorkspaceSettings) => void
const listeners = new Set<Listener>()

const HOME_LAYOUT: HomeLayout =
  process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux'

export function onWorkspaceSettings(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getWorkspaceSettings(): WorkspaceSettings {
  return normalizeWorkspaceSettings(getSetting<unknown>(WORKSPACE_SETTINGS_KEY, null), HOME_LAYOUT)
}

export function setWorkspaceSettings(value: unknown): WorkspaceSettings {
  const normalized = normalizeWorkspaceSettings(value, HOME_LAYOUT)
  saveSetting(WORKSPACE_SETTINGS_KEY, normalized)
  for (const listener of listeners) listener(normalized)
  return normalized
}

/** Save only the settings a window changed, merged onto what is saved now: two windows saving
 *  different settings at once never undo each other. */
export function patchWorkspaceSettings(patch: unknown): WorkspaceSettings {
  const changes = patch && typeof patch === 'object' ? (patch as Record<string, unknown>) : {}
  return update((s) => ({ ...s, ...changes }) as WorkspaceSettings)
}

export type WorkspaceListKey = 'blocked' | 'commandRules' | 'fileRules'

/** Add an item to a settings list, or take one out, against the list as saved now: two windows
 *  adding different items both keep theirs. */
export function editWorkspaceList(
  key: WorkspaceListKey,
  op: 'add' | 'remove',
  value: unknown
): WorkspaceSettings {
  const same = (item: unknown): boolean => JSON.stringify(item) === JSON.stringify(value)
  return update((s) => {
    const list = s[key] as unknown[]
    const next =
      op === 'add' ? (list.some(same) ? list : [...list, value]) : list.filter((i) => !same(i))
    return { ...s, [key]: next } as WorkspaceSettings
  })
}

/** Turn Allow everything on or off for one chat, against the saved list. */
export function setAllowAllChat(conversationId: string, on: boolean): WorkspaceSettings {
  return update((s) => ({
    ...s,
    allowAllChats: on
      ? [...new Set([...s.allowAllChats, conversationId])]
      : s.allowAllChats.filter((id) => id !== conversationId)
  }))
}

function update(change: (s: WorkspaceSettings) => WorkspaceSettings): WorkspaceSettings {
  return setWorkspaceSettings(change(getWorkspaceSettings()))
}

/** A folder as stored: absolute and real, so symlinked paths compare equal. */
export function canonicalFolder(folder: string): string {
  const expanded = folder.startsWith('~') ? path.join(homedir(), folder.slice(1)) : folder
  const absolute = path.resolve(expanded)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

/** Grant a folder to one chat, or to every chat when `conversationId` is omitted. */
export function grantFolder(folder: string, conversationId?: string): WorkspaceSettings {
  const real = canonicalFolder(folder)
  return update((s) => {
    if (!conversationId) {
      const chatFolders = Object.fromEntries(
        Object.entries(s.chatFolders).map(([id, list]) => [id, list.filter((f) => f !== real)])
      )
      return {
        ...s,
        folders: s.folders.includes(real) ? s.folders : [...s.folders, real],
        chatFolders
      }
    }
    if (s.folders.includes(real)) return s
    const own = s.chatFolders[conversationId] ?? []
    return {
      ...s,
      chatFolders: { ...s.chatFolders, [conversationId]: own.includes(real) ? own : [...own, real] }
    }
  })
}

/** Remove a folder from one chat, or from every chat and every chat's own list. */
export function revokeFolder(folder: string, conversationId?: string): WorkspaceSettings {
  return update((s) => {
    if (conversationId) {
      const own = (s.chatFolders[conversationId] ?? []).filter((f) => f !== folder)
      const chatFolders = { ...s.chatFolders }
      if (own.length) chatFolders[conversationId] = own
      else delete chatFolders[conversationId]
      return { ...s, chatFolders }
    }
    const chatFolders = Object.fromEntries(
      Object.entries(s.chatFolders).map(([id, list]) => [id, list.filter((f) => f !== folder)])
    )
    return { ...s, folders: s.folders.filter((f) => f !== folder), chatFolders }
  })
}

export function addCommandRule(rule: string): WorkspaceSettings {
  return update((s) => ({ ...s, commandRules: normalizeCommandRules([...s.commandRules, rule]) }))
}

export function addFileRule(rule: FileRule): WorkspaceSettings {
  return update((s) =>
    s.fileRules.some((r) => r.op === rule.op && r.folder === rule.folder)
      ? s
      : { ...s, fileRules: [...s.fileRules, rule] }
  )
}

export function chatFolders(conversationId?: string): string[] {
  return foldersForChat(getWorkspaceSettings(), conversationId)
}

/** Blocked folders as absolute paths, each with its real path too: the paths checked against
 *  them are resolved, so a symlinked home (/var/home) or a stow-managed ~/.ssh still matches. */
export function blockedFolders(settings: WorkspaceSettings = getWorkspaceSettings()): string[] {
  const home = homedir()
  return [
    ...new Set(
      settings.blocked.flatMap((b) => {
        const abs = path.isAbsolute(b) ? b : path.join(home, b)
        try {
          return [abs, realpathSync(abs)]
        } catch {
          return [abs]
        }
      })
    )
  ]
}
