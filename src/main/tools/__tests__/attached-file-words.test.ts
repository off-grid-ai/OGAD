import { describe, expect, it } from 'vitest'
import { withAttachedFilesInHand } from '../attached-file-words'

describe('the name of an attached file in a message', () => {
  it.each([
    ['Summarise notes.txt.', 'Summarise this message.'],
    ['What does "Notes.txt" say?', 'What does "this message" say?'],
    ['Write a summary of notes.txt to notes.txt', 'Write a summary of this message to notes.txt'],
    ['请总结notes.txt的内容', '请总结this message的内容'],
    ['これはnotes.txtです', 'これはthis messageです'],
    ['notes.txt를 요약해 줘', 'this message를 요약해 줘']
  ])('stands for the message: %s', (message, heard) => {
    expect(withAttachedFilesInHand(message, ['notes.txt'])).toBe(heard)
  })

  it.each([
    'Read archived-notes.txt',
    'Read my_notes.txt',
    'Read notes.txt.bak',
    'Write this to ~/work/notes.txt',
    'Open C:\\work\\notes.txt',
    'Save the answer as notes.txt',
    'Write this to notes.txt',
    'Write this to "notes.txt"',
    'Write this to “notes.txt”',
    `Write ${'a line about tea, '.repeat(100)}to notes.txt`
  ])('stays when it is another file or a place to write: %s', (message) => {
    expect(withAttachedFilesInHand(message, ['notes.txt'])).toBe(message)
  })
})
