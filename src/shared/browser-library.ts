/**
 * What the built-in browser keeps for the person beyond the open pages: every visit (history),
 * bookmarks, downloads, and whether the Vault can sign in to the page. Shared by main, preload
 * and the browser chrome.
 */

/** One page visit. Task visits carry the task, so the agent can see where it has been. */
export interface BrowserVisit {
  visitId: number
  url: string
  title: string
  visitedAt: number
  /** Set when a Web Use task opened the page, not the person. */
  taskId?: string
}

export interface BrowserBookmark {
  bookmarkId: string
  url: string
  title: string
  createdAt: number
}

export type BrowserDownloadState = 'progressing' | 'completed' | 'cancelled' | 'interrupted'

export interface BrowserDownload {
  downloadId: string
  url: string
  fileName: string
  /** Where the file is saved. Empty until the browser has picked a path. */
  savePath: string
  receivedBytes: number
  /** 0 when the site does not say. */
  totalBytes: number
  state: BrowserDownloadState
  paused: boolean
  startedAt: number
}

/** Whether the Vault can sign in to the page. It never carries a password. */
export type BrowserVaultState =
  | { state: 'unavailable' }
  | { state: 'locked' }
  | { state: 'none' }
  | { state: 'available'; logins: BrowserVaultLogin[] }

export interface BrowserVaultLogin {
  uuid: string
  title: string
  username: string
}

export type BrowserFillOutcome =
  | { ok: true; username: string }
  | { ok: false; reason: 'locked' | 'no_login' | 'no_form' | 'origin_mismatch' | 'unavailable' }

/** Commands the page's own keyboard shortcuts ask the browser chrome to show. */
export type BrowserChromeCommand = 'focus-address' | 'find' | 'history' | 'bookmarks' | 'downloads'

export interface BrowserFindResult {
  sessionId: string
  activeMatch: number
  matches: number
}

/** History search: newest first, at most this many rows per page. */
export const BROWSER_HISTORY_PAGE = 100
/** Visits older than this are dropped, the same window Chrome keeps. */
export const BROWSER_HISTORY_DAYS = 90

/** A browser on this computer whose sign-ins can be copied into the built-in browser. */
export interface BrowserImportSource {
  id: 'brave' | 'chrome' | 'edge' | 'chromium'
  label: string
  /** Its profiles, the one last used first. */
  profiles: BrowserImportProfile[]
}

export interface BrowserImportProfile {
  /** The profile's folder, e.g. "Default" or "Profile 1". */
  dir: string
  /** The name the person gave it in that browser. */
  name: string
}

/** One site's sign-in cookies in a profile, before importing. */
export interface BrowserImportSite {
  /** Registrable domain, e.g. "github.com". */
  site: string
  cookies: number
}

export interface BrowserImportRequest {
  sourceId: BrowserImportSource['id']
  profileDir: string
  /** Only these sites. Omitted: every site in the profile. */
  sites?: string[]
}

export type BrowserImportResult =
  | { ok: true; imported: number; skipped: number; sites: number }
  | {
      ok: false
      reason: 'not_found' | 'no_key' | 'locked_by_browser' | 'in_use' | 'failed'
      detail?: string
    }

/** Marks the error a site listing rejects with when the browser still holds its cookie file. */
export const IN_USE_MARK = 'in_use:'

/** True when a site listing failed because the browser is still running. */
export function isInUseError(error: unknown): boolean {
  return String(error).includes(IN_USE_MARK)
}
