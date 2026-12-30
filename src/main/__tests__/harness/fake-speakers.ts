// The program OGAI-E tells the people in a recording apart with, for tests that go through the real SDK, server and app.
// This small script stands in its place: whoever talks at another loudness is another person, second by second.
import fs from 'node:fs'
import path from 'node:path'

const PROGRAM = `#!${process.execPath}
const fs = require('node:fs')
const wav = fs.readFileSync(process.argv[2]).subarray(44)
const people = []
const turns = []
const voices = {}
for (let at = 0; at + 32000 <= wav.length; at += 32000) {
  let loudest = 0
  for (let i = at; i < at + 32000; i += 2) loudest = Math.max(loudest, wav.readInt16LE(i))
  const person = Math.round(loudest / 1000)
  if (!person) continue
  if (!people.includes(person)) people.push(person)
  const speaker = 'S' + (people.indexOf(person) + 1)
  turns.push({ start: at / 32000, end: at / 32000 + 1, speaker })
  voices[speaker] = Array.from({ length: 32 }, (_, i) => (i === person ? 1 : 0))
}
console.log(JSON.stringify({ turns, voices }))
`

/** Put it among the engine programs in `binDir`. */
export function installFakeSpeakers(binDir: string): void {
  const dir = path.join(binDir, 'speaker-diarize')
  fs.mkdirSync(path.join(dir, 'models'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'speaker-diarize'), PROGRAM, { mode: 0o755 })
}

/** A 16 kHz mono WAV with these people talking for a second each, a person being a loudness from 1 to 30. */
export function talk(...people: number[]): Buffer {
  const wav = Buffer.alloc(44 + people.length * 32_000)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  ;[16, 0x10001, 16_000, 32_000, 0x100002].forEach((value, i) =>
    wav.writeUInt32LE(value, 16 + 4 * i)
  )
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  people.forEach((person, second) => {
    for (let i = 0; i < 16_000; i++)
      wav.writeInt16LE(Math.round(Math.sin(i / 4) * person * 1000), 44 + second * 32_000 + i * 2)
  })
  return wav
}
