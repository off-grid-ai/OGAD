import fs from 'node:fs'
import path from 'node:path'

/**
 * Put a fake chat engine where OGAI-E starts it: `<binDir>/llama/llama-server`, or the folder of
 * another chip's build. `fixture` is a file in e2e/fixtures.
 *
 * OGAI-E asks an engine for its graphics cards before it starts one. A fixture that says nothing
 * about cards has none here, so its model runs on the processor. Without an answer the fixture
 * would start serving instead, and OGAI-E would wait a minute for it to end.
 */
export function installFakeEngine(binDir: string, fixture: string, folder = 'llama'): void {
  const source = fs.readFileSync(path.resolve('e2e/fixtures', fixture), 'utf8')
  const engine = path.join(binDir, folder, 'llama-server')
  fs.mkdirSync(path.dirname(engine), { recursive: true })
  const noCards = "if (process.argv.includes('--list-devices')) process.exit(0)\n"
  fs.writeFileSync(
    engine,
    source.includes('--list-devices') ? source : source.replace(/^(#!.*\n)?/, `$1${noCards}`),
    { mode: 0o755 }
  )
}
