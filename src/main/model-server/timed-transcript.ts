// A transcript with its times, in the formats Whisper's own server writes.
import type { Transcript } from '../transcription/types'

const FORMATS = ['verbose_json', 'srt', 'vtt'] as const
type TimedFormat = (typeof FORMATS)[number]

export const isTimedFormat = (format: string): format is TimedFormat =>
  (FORMATS as readonly string[]).includes(format)

function clock(seconds: number, point: ',' | '.'): string {
  const ms = Math.round(seconds * 1000)
  const two = (value: number): string => String(Math.floor(value)).padStart(2, '0')
  const rest = String(ms % 1000).padStart(3, '0')
  return `${two(ms / 3_600_000)}:${two((ms / 60_000) % 60)}:${two((ms / 1000) % 60)}${point}${rest}`
}

export function timedTranscript(
  { text, segments = [], language }: Transcript,
  format: TimedFormat
): Record<string, unknown> {
  if (format === 'verbose_json')
    return {
      task: 'transcribe',
      ...(language ? { language } : {}),
      duration: segments.at(-1)?.end ?? 0,
      text: text.replace(/\s+/g, ' ').trim(),
      segments: segments.map((segment, id) => ({ id, ...segment }))
    }
  const point = format === 'srt' ? ',' : '.'
  const lines = segments.map(
    ({ start, end, text: said }, at) =>
      `${format === 'srt' ? `${at + 1}\n` : ''}${clock(start, point)} --> ${clock(end, point)}\n${said.trim()}\n`
  )
  return { text: (format === 'vtt' ? 'WEBVTT\n\n' : '') + lines.join('\n') }
}
