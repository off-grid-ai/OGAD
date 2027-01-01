/**
 * What a person reads when the chat model is not there. OGAI-E reads the engine and names the cause (its own tests cover
 * that); the app says what to do about it. A blank "server is not running" once had people blaming code signing for an
 * engine too old for the model.
 */
import { describe, it, expect } from 'vitest'
import { LOAD_FAILURE_CODES } from 'ogai-e'
import { DID_NOT_START_REASON, failureWords } from '../llama-error'

describe('failureWords', () => {
  it('names the kind of model the engine is too old for, and the update that fixes it', () => {
    const reason = failureWords('engine_outdated', { architecture: 'gemma4' })
    expect(reason).toContain('(gemma4) is too new')
    expect(reason).toContain('Update Off Grid AI')
  })

  it('names the Mac, Windows PC or Linux computer that is out of memory', () => {
    expect(failureWords('out_of_memory', {}, 'darwin')).toContain('than this Mac has free')
    expect(failureWords('out_of_memory', {}, 'win32')).toContain('than this Windows PC has free')
    expect(failureWords('out_of_memory', {}, 'linux')).toContain(
      'than this Linux computer has free'
    )
  })

  it('says which port another program holds, and nothing about a port it does not know', () => {
    expect(failureWords('port_in_use', { port: 8439 })).toBe(
      'Another program, often a second copy of Off Grid AI, is using what the chat model needs (port 8439). Close it, then restart the chat model in Settings.'
    )
    expect(failureWords('port_in_use')).not.toMatch(/\d|\(/)
  })

  it('says a model made for another engine cannot run here, not that it is corrupt', () => {
    expect(failureWords('model_unsupported')).toBe(
      "This model was made for a different engine and can't run on this computer. Delete it, or choose another model."
    )
  })

  it('blames the file only when the file is what is wrong', () => {
    for (const code of LOAD_FAILURE_CODES.filter(
      (c) => !['model_corrupt', 'model_missing'].includes(c)
    ))
      expect(failureWords(code) ?? '').not.toMatch(/corrupt|damaged|download/i)
    for (const code of ['engine_start_failed', 'model_load_unexplained'])
      expect(failureWords(code)).toBe(DID_NOT_START_REASON)
    expect(failureWords('not_a_chat_model')).toContain('Pick a chat model')
  })

  it("leaves a graphics driver's gap to OGAI-E, which names the missing feature", () => {
    expect(failureWords('gpu_unsupported', { extension: 'VK_KHR_shader_bfloat16' })).toBeUndefined()
  })

  it('never tells a person to update or install OGAI-E, which they have never heard of', () => {
    for (const code of LOAD_FAILURE_CODES) expect(failureWords(code) ?? '').not.toContain('OGAI-E')
    for (const code of ['engine_outdated', 'missing_library'])
      expect(failureWords(code)).toContain('Off Grid AI')
  })
})
