import { makeMacAppWritable } from './make-writable.mjs'
import { thinMacUniversalBinaries } from './thin-mac-binaries.mjs'

// electron-builder runs afterPack before code signing: everything here changes files that
// the signing pass then signs in their final form.
export default async function afterPack(context) {
  makeMacAppWritable(context)
  thinMacUniversalBinaries(context)
}
