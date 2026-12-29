import { describe, it, expect } from 'vitest'
import { errBody, errBodyFor, errMeta, noModelInstalled } from '../errors'

describe('errBody', () => {
  it('defaults the type to invalid_request_error', () => {
    expect(errBody('bad')).toEqual({ error: { message: 'bad', type: 'invalid_request_error' } })
  })

  it('uses a provided type', () => {
    expect(errBody('gone', 'not_found')).toEqual({ error: { message: 'gone', type: 'not_found' } })
  })
})

describe('errMeta', () => {
  it('defaults to 500 / server_error for an error with no status', () => {
    expect(errMeta(new Error('boom'))).toEqual({
      status: 500,
      type: 'server_error',
      message: 'boom'
    })
  })

  it('maps status 501 to not_installed', () => {
    const e = Object.assign(new Error('no model'), { status: 501 })
    expect(errMeta(e)).toEqual({ status: 501, type: 'not_installed', message: 'no model' })
  })

  it('maps status 502 to upstream_error', () => {
    const e = Object.assign(new Error('down'), { status: 502 })
    expect(errMeta(e)).toEqual({ status: 502, type: 'upstream_error', message: 'down' })
  })

  it('maps status 400 to invalid_request_error', () => {
    const e = Object.assign(new Error('bad req'), { status: 400 })
    expect(errMeta(e)).toEqual({ status: 400, type: 'invalid_request_error', message: 'bad req' })
  })

  it('maps any other status to server_error', () => {
    const e = Object.assign(new Error('teapot'), { status: 418 })
    expect(errMeta(e)).toEqual({ status: 418, type: 'server_error', message: 'teapot' })
  })

  it('stringifies a non-Error thrown value', () => {
    expect(errMeta('plain string')).toEqual({
      status: 500,
      type: 'server_error',
      message: 'plain string'
    })
  })

  it('handles undefined (defaults status 500, message "undefined")', () => {
    expect(errMeta(undefined)).toEqual({ status: 500, type: 'server_error', message: 'undefined' })
  })
})

describe('noModelInstalled', () => {
  it('names the kind and the catalog model to pull', () => {
    const missing = noModelInstalled('chat', 'LiquidAI/LFM3-1.7B-GGUF')
    expect(missing.status).toBe(409)
    expect(missing.body.error.type).toBe('model_not_installed')
    expect(missing.body.error.suggested_model).toBe('LiquidAI/LFM3-1.7B-GGUF')
    expect(missing.body.error.message).toContain('No chat model is installed')
    expect(missing.body.error.message).toContain(
      'POST /v1/models/pull {"id":"LiquidAI/LFM3-1.7B-GGUF"}'
    )
  })

  it('points at the catalog when it has no model to suggest', () => {
    const missing = noModelInstalled('image', null)
    expect(missing.body.error.message).toContain('No image model is installed')
    expect(missing.body.error.message).toContain('GET /v1/models/catalog')
    expect(missing.body.error).not.toHaveProperty('suggested_model')
  })
})

describe('errMeta with a carried type', () => {
  it('keeps the type the error carries', () => {
    const error = Object.assign(new Error('none yet'), { status: 409, type: 'model_not_installed' })
    expect(errMeta(error)).toEqual({
      status: 409,
      type: 'model_not_installed',
      message: 'none yet'
    })
  })
})

describe('errBodyFor', () => {
  it('gives a thrown no-model error the same body as the chat 409, suggested model included', () => {
    const missing = noModelInstalled('image', 'offgrid-ai/dreamshaper-xl-v2-turbo-GGUF')
    const thrown = Object.assign(new Error(missing.body.error.message), {
      status: missing.status,
      type: missing.body.error.type,
      suggested_model: missing.body.error.suggested_model
    })
    const meta = errMeta(thrown)
    expect(meta.status).toBe(409)
    expect(errBodyFor(meta)).toEqual(missing.body)
  })

  it('adds no suggested_model when the error carries none', () => {
    const body = errBodyFor(errMeta(Object.assign(new Error('busy'), { status: 503 })))
    expect(body).toEqual({ error: { message: 'busy', type: 'server_error' } })
  })
})
