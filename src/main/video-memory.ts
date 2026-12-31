// Video memory saving: idle weights wait in RAM and decoding works in tiles. Both save graphics memory and make a clip
// slower. 'fit' (the default, and what Fastest settings sets) lets OGAI-E skip them when the card clearly has room, and
// it uses them on the same card if that run fails. 'save' always uses them.

import { getSetting, saveSetting } from './database'

export type VideoMemoryMode = 'save' | 'fit'

const KEY = 'runtime:video-memory'

export function getVideoMemoryMode(): VideoMemoryMode {
  return getSetting<unknown>(KEY, 'fit') === 'save' ? 'save' : 'fit'
}

export function setVideoMemoryMode(mode: VideoMemoryMode): void {
  saveSetting(KEY, mode)
}
