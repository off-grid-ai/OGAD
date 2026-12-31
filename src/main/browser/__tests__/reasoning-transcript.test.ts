import { describe, expect, it } from 'vitest'
import { createReasoningTranscript } from '../reasoning-transcript'

const LIMIT = 12_000

/** One attempt as the task loop sends it: an empty start, all the text so far for each word, then the end. */
function attempt(
  show: ReturnType<typeof createReasoningTranscript>,
  step: number,
  words: string[]
): string {
  show({ step, content: '', live: true })
  let content = ''
  for (const word of words) {
    content = `${content}${word} `.slice(-LIMIT)
    show({ step, content, live: true })
  }
  return show({ step, content, live: false })
}

const words = (name: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `${name}${index}`)

describe('the reasoning shown for a web task', () => {
  it('keeps both tries at one step, each once', () => {
    const show = createReasoningTranscript()
    attempt(show, 1, words('first', 200))
    const shown = attempt(show, 1, words('second', 200))
    expect(shown).toBe(
      ['### Step 1', words('first', 200).join(' '), words('second', 200).join(' ')].join('\n\n')
    )
  })

  it('does not grow past the reply when a reply is longer than what is kept of it', () => {
    const show = createReasoningTranscript()
    const shown = attempt(show, 1, words('long', 5_000))
    expect(shown.length).toBeLessThanOrEqual(LIMIT + 20)
    expect(shown.endsWith('long4999')).toBe(true)
  })

  it('stays small through many long tries at one step', () => {
    const show = createReasoningTranscript()
    let shown = ''
    for (let index = 0; index < 5; index++) shown = attempt(show, 1, words(`try${index}x`, 2_500))
    expect(shown.length).toBeLessThanOrEqual(5 * (LIMIT + 10))
  })

  it('keeps earlier steps when the next one starts', () => {
    const show = createReasoningTranscript()
    attempt(show, 1, ['Open', 'prices'])
    expect(show({ step: 2, content: '', live: true })).toBe('### Step 1\n\nOpen prices')
    expect(show({ step: 2, content: 'Read', live: true })).toBe(
      '### Step 1\n\nOpen prices\n\n### Step 2\n\nRead'
    )
  })

  it('adds the reason given for an action after the reply, unless the reply already says it', () => {
    const show = createReasoningTranscript()
    attempt(show, 1, ['The', 'price', 'is', 'shown'])
    expect(show({ step: 1, content: 'price is shown', live: false })).toBe(
      '### Step 1\n\nThe price is shown'
    )
    expect(show({ step: 1, content: 'The table lists it', live: false })).toBe(
      '### Step 1\n\nThe price is shown\n\nThe table lists it'
    )
  })
})
