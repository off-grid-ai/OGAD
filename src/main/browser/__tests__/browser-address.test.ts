import { describe, expect, it } from 'vitest'
import { explicitBrowserAddress, normalizeBrowserAddress } from '../browser-address'

describe('normalizeBrowserAddress', () => {
  it('opens a local address, with or without a port, over HTTP instead of searching for it', () => {
    expect(normalizeBrowserAddress('localhost:8777')).toBe('http://localhost:8777/')
    expect(normalizeBrowserAddress('localhost')).toBe('http://localhost/')
    expect(normalizeBrowserAddress('127.0.0.1:3000/app')).toBe('http://127.0.0.1:3000/app')
    expect(normalizeBrowserAddress('192.168.1.20')).toBe('http://192.168.1.20/')
    expect(normalizeBrowserAddress('devbox:5173')).toBe('http://devbox:5173/')
  })

  it('opens a host name over HTTPS and keeps a typed scheme', () => {
    expect(normalizeBrowserAddress('github.com')).toBe('https://github.com/')
    expect(normalizeBrowserAddress('http://example.com/a')).toBe('http://example.com/a')
  })

  it('searches for words, and refuses other protocols', () => {
    expect(normalizeBrowserAddress('local ai models')).toBe(
      'https://www.google.com/search?q=local%20ai%20models'
    )
    expect(normalizeBrowserAddress('javascript:alert(1)')).toBe(
      'https://www.google.com/search?q=javascript%3Aalert(1)'
    )
    expect(normalizeBrowserAddress('  ')).toBeNull()
  })
})

describe('the address a person wrote in a task', () => {
  it.each([
    ['Go to bbc.co.uk and read the top story', 'https://bbc.co.uk/'],
    ['Find the price on books.toscrape.com', 'https://books.toscrape.com/'],
    ['Open www.gov.uk/browse/tax please', 'https://www.gov.uk/browse/tax'],
    ['Read example.com/a.pdf', 'https://example.com/a.pdf'],
    ['Open example.com.', 'https://example.com/'],
    ['Is it open today (see mail.google.com)?', 'https://mail.google.com/'],
    [
      'Read https://en.wikipedia.org/wiki/Cat_(animal).',
      'https://en.wikipedia.org/wiki/Cat_(animal)'
    ],
    ['Open http://localhost:3000/login', 'http://localhost:3000/login'],
    ['Send report.pdf to example.org, then stop', 'https://example.org/'],
    ['打开example.com看看', 'https://example.com/']
  ])('%s', (goal, address) => {
    expect(explicitBrowserAddress(goal)).toBe(address)
  })

  it.each([
    'open report.pdf',
    'Write to ann@example.com',
    'Pay 12.50 for it',
    'Find a hotel in Rome'
  ])('finds none in: %s', (goal) => {
    expect(explicitBrowserAddress(goal)).toBeNull()
  })
})
