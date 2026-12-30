// What electron-builder fetches into build/ before it packs an app: the engines, and the spelling dictionaries.
import prepareSpelling from './prepare-spelling.mjs'
import stageOgaiE from './stage-ogai-e.mjs'

export default async function beforePack(context) {
  await stageOgaiE(context)
  await prepareSpelling(context)
}
