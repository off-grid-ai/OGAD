/**
 * "Run it on my computer": the phone's task runs here as a routine, so changes wait for approval,
 * and the phone always gets an answer it can show (done, waiting, out of time or failed).
 */
import { describe, expect, it, vi } from 'vitest'
import { runComputerTask, type ComputerTaskChat } from '../computer-task'

const chatWith = (impl: ComputerTaskChat): ReturnType<typeof vi.fn<ComputerTaskChat>> => vi.fn(impl)

describe('runComputerTask', () => {
  it('runs the goal as a routine with connectors, and returns the answer', async () => {
    const chat = chatWith(async () => ({ answer: ' Found 3 PDFs in Downloads. ', toolCalls: [{ status: 'completed' }] }))
    const result = await runComputerTask({ goal: ' list the PDFs in Downloads ' }, 'chat-1', chat)
    expect(result).toEqual({ text: 'Found 3 PDFs in Downloads.', isError: false })
    expect(chat).toHaveBeenCalledWith(
      'list the PDFs in Downloads',
      expect.objectContaining({ actionSource: 'routine', conversationId: 'chat-1', connectors: true })
    )
  })

  it('says how many changes wait for approval, and where to answer', async () => {
    const one = await runComputerTask({ goal: 'rename it' }, 'c', async () => ({
      answer: '',
      toolCalls: [{ status: 'pending' }, {}]
    }))
    expect(one.text).toBe('Done.\n\n1 change is waiting for your approval. Answer on your phone or your computer.')
    const two = await runComputerTask({ goal: 'tidy up' }, 'c', async () => ({
      answer: 'Ready.',
      toolCalls: [{ status: 'pending' }, { status: 'pending' }]
    }))
    expect(two.text).toMatch(/^Ready\.\n\n2 changes are waiting/)
  })

  it('refuses an empty task without running anything', async () => {
    const chat = chatWith(async () => ({ answer: 'x', toolCalls: [] }))
    expect(await runComputerTask({}, 'c', chat)).toEqual({ text: 'Say what to do on the computer.', isError: true })
    expect(chat).not.toHaveBeenCalled()
  })

  it('stops at the time budget and says so', async () => {
    const result = await runComputerTask({ goal: 'a long job' }, 'c', (_goal, { signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
    , 5)
    expect(result).toEqual({
      text: 'Your computer ran out of time on this task. Try a smaller part of it.',
      isError: true
    })
  })

  it('passes on why it failed, or just that it failed', async () => {
    expect(
      await runComputerTask({ goal: 'x' }, 'c', async () => {
        throw new Error('No chat model is loaded.')
      })
    ).toEqual({ text: 'Your computer could not finish this task. No chat model is loaded.', isError: true })
    expect(
      await runComputerTask({ goal: 'x' }, 'c', async () => {
        throw 'odd'
      })
    ).toEqual({ text: 'Your computer could not finish this task.', isError: true })
  })
})
