import { describe, expect, it } from 'vitest'
import { askForAnswerNow, emptyAnswerReason } from '../empty-answer'

describe('emptyAnswerReason', () => {
  it('says the allowance ran out, and how to give it more', () => {
    // Reported: a God turn showed "No response returned." with no reason.
    expect(emptyAnswerReason('length', 1200)).toMatch(/1200 tokens.*Settings > Text/)
  })

  it('names a provider block and any other empty finish plainly', () => {
    expect(emptyAnswerReason('content_filter', 1)).toMatch(/blocked/)
    expect(emptyAnswerReason('stop', 1)).toMatch(/without an answer/)
    expect(emptyAnswerReason(null, 1)).toMatch(/without an answer/)
  })
})

describe('askForAnswerNow', () => {
  it('keeps the photos of the question it joins', () => {
    const photo = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }
    const asked = { role: 'user', content: [{ type: 'text', text: 'What is this?' }, photo] }
    const sent = askForAnswerNow([{ role: 'system', content: 'Be kind.' }, asked])
    expect(sent.map((turn) => turn.role)).toEqual(['system', 'user'])
    expect(sent[1]?.content).toEqual([
      ...asked.content,
      { type: 'text', text: expect.stringMatching(/^Answer the user now/) }
    ])
    expect(asked.content).toHaveLength(2)
  })
})
