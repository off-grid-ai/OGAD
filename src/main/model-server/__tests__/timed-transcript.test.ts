import { expect, it } from 'vitest'
import { isTimedFormat, timedTranscript } from '../timed-transcript'

const heard = {
  text: ' Hello there.\n General. ',
  segments: [
    { start: 0, end: 1.5, text: ' Hello there.' },
    { start: 3661.25, end: 3662, text: ' General.' }
  ]
}

it('gives each part of a recording with its times', () => {
  expect(timedTranscript(heard, 'verbose_json')).toMatchObject({
    text: 'Hello there. General.',
    duration: 3662,
    segments: [
      { id: 0, start: 0, end: 1.5 },
      { id: 1, text: ' General.' }
    ]
  })
})

it('writes subtitles in both formats', () => {
  expect(timedTranscript(heard, 'srt').text).toBe(
    '1\n00:00:00,000 --> 00:00:01,500\nHello there.\n\n2\n01:01:01,250 --> 01:01:02,000\nGeneral.\n'
  )
  expect(String(timedTranscript(heard, 'vtt').text)).toMatch(
    /^WEBVTT\n\n00:00:00\.000 --> 00:00:01\.500\nHello there\.\n/
  )
})

it('leaves the plain formats to the route', () => {
  expect(['json', 'text', '', 'verbose_json', 'srt', 'vtt'].filter(isTimedFormat)).toEqual([
    'verbose_json',
    'srt',
    'vtt'
  ])
})
