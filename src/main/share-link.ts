// Share links from the OS, handed to Pro to offer: a Vault item (offgrid://share/<id>#<key>) and a shared
// meeting (offgrid://meeting/<id>#<key>, "Open in Off Grid AI" on a shared meeting's page). Only these exact
// shapes are read; the person decides whether to open and save what is behind them
// (pro/main/vault/share-ipc.ts, pro/main/meeting-share-import.ts).
import { callHook, hasHook, HOOKS } from './bootstrap/hookRegistry'

/** A link that launched the app arrives before Pro has started; offer it once Pro answers. */
function offerToPro(hook: string, link: string, onNoPro?: () => void): void {
  let tries = 0
  const offer = (): void => {
    if (callHook<boolean>(hook, link) === true) return
    tries += 1
    // No Pro by now: this is a free profile, so show where shared meetings go instead of nothing.
    if (tries === 15 && !hasHook(hook)) onNoPro?.()
    if (tries < 60) setTimeout(offer, 1000).unref()
  }
  offer()
}

/** Hands a share link from the OS to Pro. Anything else: ignored. */
export function handOverShareLink(url: string | undefined, openMeetings?: () => void): void {
  const vault = /^offgrid:\/\/share\/([A-Za-z0-9_-]{22})\/?#([A-Za-z0-9_-]{43})$/.exec(url ?? '')
  if (vault) {
    offerToPro(HOOKS.vaultShareLink, `https://getoffgridai.co/s/${vault[1]}/#${vault[2]}`)
    return
  }
  const meeting =
    /^offgrid:\/\/meeting\/[A-Za-z0-9_-]{22}\/?(?:\?again=[A-Za-z0-9_-]{43})?#[A-Za-z0-9_-]{43}$/
  if (url && meeting.test(url)) offerToPro(HOOKS.meetingShareLink, url, openMeetings)
}
