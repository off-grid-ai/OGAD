// Which paired browsers say a call is live in them right now (Google Meet, Teams or Zoom on
// the web). The extension sends only the platform, never a URL or a title, while the call's tab
// has made sound in the last few minutes, and says when it ends. A report older than
// FRESH_MS counts for nothing: a browser that quit or slept cannot keep a recording going.

export type BrowserMeetingPlatform = 'meet' | 'teams' | 'zoom'

const PLATFORMS: readonly BrowserMeetingPlatform[] = ['meet', 'teams', 'zoom']

/** The extension repeats a live call every minute; two missed reports end it. */
export const FRESH_MS = 150_000

const reports = new Map<string, { platform: BrowserMeetingPlatform; at: number }>()

/** A platform, null for "no call", undefined for anything else. */
export function parseMeetingPlatform(raw: unknown): BrowserMeetingPlatform | null | undefined {
  if (raw === null) return null
  return PLATFORMS.find((platform) => platform === raw)
}

export function recordBrowserMeeting(
  browserId: string,
  platform: BrowserMeetingPlatform | null,
  at: number
): void {
  if (platform) reports.set(browserId, { platform, at })
  else reports.delete(browserId)
}

export function forgetBrowserMeeting(browserId: string): void {
  reports.delete(browserId)
}

/** The live call some paired browser reported recently enough, or null. */
export function browserMeeting(now: number): BrowserMeetingPlatform | null {
  for (const report of reports.values()) {
    if (now - report.at < FRESH_MS) return report.platform
  }
  return null
}
