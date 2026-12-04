import { describe, expect, it } from 'vitest'
import { normalizeBrowserAddress } from '../browser-address'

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
