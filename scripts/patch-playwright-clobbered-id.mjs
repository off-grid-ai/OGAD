// Playwright's selector builder reads `element.id`; on a <form> with an <input name="id"> that is the
// input element, not a string, and `quoteCSSAttributeValue` throws "text.replace is not a function".
// The aria-ref lookup turns that into "Ref … not found in the current page snapshot", so no control in
// such a form could be clicked or typed into (26 Nov, crm_from_email: every "Add note" and "Merge into").
// Only a string id is used as a selector token.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const BAD = 'if (element.id) {\\n      const token = makeSelectorForId(element.id);'
const GOOD = 'if (typeof element.id === "string" && element.id) {\\n      const token = makeSelectorForId(element.id);'
const root = path.dirname(createRequire(import.meta.url).resolve('../package.json'))
const files = [
  'node_modules/playwright-core/lib/coreBundle.js',
  'node_modules/playwright/node_modules/playwright-core/lib/coreBundle.js'
].map((f) => path.join(root, f))
for (const file of files) {
  if (!fs.existsSync(file)) continue
  const text = fs.readFileSync(file, 'utf8')
  if (text.includes(GOOD)) continue
  if (!text.includes(BAD)) {
    console.warn(`[patch-playwright-clobbered-id] pattern not found in ${file}; Playwright changed, check the fix`)
    continue
  }
  fs.writeFileSync(file, text.replace(BAD, GOOD))
  console.log(`[patch-playwright-clobbered-id] patched ${path.relative(root, file)}`)
}
