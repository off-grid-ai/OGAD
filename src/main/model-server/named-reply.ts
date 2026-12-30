// OGAI-E holds each model under a name of its own. People's apps know a model by the id our API lists, so that is
// the name their replies carry.
import { Transform } from 'node:stream'

/** A reply on its way to the client, with every `"model":"<known>"` in it saying `shown` instead. Inside a reply's own
 *  text the quotes are escaped, so words that look like the field are left as they are. */
export function renamedReply(known: string, shown: string): Transform {
  // Latin-1 keeps one character for each byte, so a letter split between two reads stays whole.
  const bytes = (name: string): string =>
    Buffer.from(`"model":${JSON.stringify(name)}`).toString('latin1')
  const from = bytes(known)
  const to = bytes(shown)
  let held = ''
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const text = (held + chunk.toString('latin1')).replaceAll(from, () => to)
      let partial = Math.min(from.length - 1, text.length)
      while (partial > 0 && !text.endsWith(from.slice(0, partial))) partial--
      held = text.slice(text.length - partial)
      done(null, Buffer.from(text.slice(0, text.length - partial), 'latin1'))
    },
    flush(done) {
      done(null, Buffer.from(held, 'latin1'))
    }
  })
}
