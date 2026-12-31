// LangChain sends prompts to LangSmith when the computer's environment asks for it. A developer who set that up for
// their own work must not have the app's chats sent there.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { RunnableLambda } from '@langchain/core/runnables'
import { awaitAllCallbacks } from '@langchain/core/callbacks/promises'
import { expect, it, vi } from 'vitest'
import '../no-telemetry'

// As a developer's own shell sets it, before the app starts.
vi.hoisted(() => {
  process.env.LANGSMITH_TRACING = 'true'
  process.env.LANGCHAIN_TRACING_V2 = 'true'
})

it('a prompt is not sent to LangSmith', async () => {
  const asked: string[] = []
  const langsmith = http.createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`)
    response.end('{}')
  })
  await new Promise<void>((resolve) => langsmith.listen(0, '127.0.0.1', resolve))
  vi.stubEnv('LANGSMITH_ENDPOINT', `http://127.0.0.1:${(langsmith.address() as AddressInfo).port}`)
  vi.stubEnv('LANGSMITH_API_KEY', 'test')
  try {
    const answer = await RunnableLambda.from((prompt: string) => `re: ${prompt}`).invoke('private')
    expect(answer).toBe('re: private')
    await awaitAllCallbacks()
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(asked).toEqual([])
  } finally {
    vi.unstubAllEnvs()
    langsmith.close()
  }
})
