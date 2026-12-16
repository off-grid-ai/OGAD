// A Vault share link from the OS (offgrid://share/<id>#<key>), handed to Pro's Vault to offer.
// Only this exact shape is read; the person decides whether to open and save it (pro/main/vault/share-ipc.ts).
import { callHook, HOOKS } from './bootstrap/hookRegistry'

/** offgrid://share/<id>#<key> -> the https share link, for Pro's Vault to offer. Anything else: ignored. */
export function handOverShareLink(url: string | undefined): void {
  const match = /^offgrid:\/\/share\/([A-Za-z0-9_-]{22})\/?#([A-Za-z0-9_-]{43})$/.exec(url ?? '')
  if (!match) return
  const link = `https://getoffgridai.co/s/${match[1]}/#${match[2]}`
  // A link that launched the app arrives before Pro has started; offer it once Pro answers.
  let tries = 0
  const offer = (): void => {
    if (callHook<boolean>(HOOKS.vaultShareLink, link) === true || ++tries >= 60) return
    setTimeout(offer, 1000).unref()
  }
  offer()
}
