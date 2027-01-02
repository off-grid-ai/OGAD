// What a message asks once its attached files are in front of the model.
//
// "Summarise this file" shares its meaning with the folder tools, so they were offered, and a small model went looking
// on the disk for a file whose text it already had. For choosing tools, an attached file is part of the message.

const KINDS =
  'file|document|doc|attachment|pdf|text file|word file|spreadsheet|csv|transcript|recording'
/** "the file report.pdf", "the document in my Downloads": another file, on the disk. */
const ELSEWHERE = String.raw`(?!\s+(?:called|named|(?:in|from|on|at)\s+(?:my\s|the\s+\w+\s+folder|[~/]|[a-z]:)|\S+\.[a-z]\w{1,4}\b))`
const ATTACHED = new RegExp(
  String.raw`\b(?:(?:this|that|the|these|those|my)\s+)?(?:attached|uploaded)\s+(?:${KINDS})s?\b|\b(?:this|these|the)\s+(?:${KINDS})s?\b${ELSEWHERE}`,
  'gi'
)
const IN_HAND = 'this message'

/** "save it as notes.txt", 'write a summary of a.txt to "notes.txt"': where the result goes, whatever is attached. */
const DESTINATION =
  /\b(?:save|write|export|put|append|add|copy)\b(?:[^.!?\n]|\.(?=\S))*\b(?:to|into|as)\s+(?:the\s+file\s+)?["'`“‘«]?$/i

/** What makes a name longer when it stands right beside it. Chinese, Japanese and others put no space round a name, so
 *  their letters don't. */
const NAME_GOES_ON = String.raw`\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}`

const escaped = (words: string): string => words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `message` with every mention of a file attached to this chat as part of the message. `names` are those files' names. */
export function withAttachedFilesInHand(message: string, names: readonly string[]): string {
  if (!names.length) return message
  const named = names.filter(Boolean).map(escaped)
  // The whole name only: notes.txt is not in archived-notes.txt, and ~/work/notes.txt is a file on the disk.
  const whole = new RegExp(
    String.raw`(?<![${NAME_GOES_ON}_.~/\\-])(?:${named.join('|')})(?![${NAME_GOES_ON}_/\\-]|\.[${NAME_GOES_ON}])`,
    'giu'
  )
  const byName = named.length
    ? message.replace(whole, (name, at: number) =>
        DESTINATION.test(message.slice(Math.max(0, at - 4000), at)) ? name : IN_HAND
      )
    : message
  return byName.replace(ATTACHED, IN_HAND)
}

const PLACE =
  /[~/\\]\w|\b[a-z]:\\|\b(?:folders?|downloads|desktop|documents folder|my documents|disk|drive|computer)\b|\b[\w-]+\.[a-z]\w{1,4}\b/i

/** Whether a message points at a place or a file on the disk, once its attached files are left out. */
export const namesAPlaceOnDisk = (message: string): boolean => PLACE.test(message)
