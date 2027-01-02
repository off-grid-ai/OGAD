/**
 * A chat turn must not stall on the embedding model. A fresh install downloads MiniLM before
 * its first use, and offline it may never arrive, so tool routing waits a bounded time and then
 * routes by words. The embedding model is the only boundary faked here; selection, lexical
 * ranking and budgeting are production code.
 */
import { describe, expect, it } from 'vitest'
import { selectChatToolSchemas } from '../chat-tool-selection'
import { previousOfferedTools } from '../sticky-tool-set'

const tool = (name: string, description: string): unknown => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties: {} } }
})

const WEATHER = tool('weather_lookup', 'Look up the weather forecast for a city')
const CALENDAR = tool('calendar_events', 'Availability, events and scheduling on your calendar')
const WEB_USE = tool(
  'web_use',
  'Do a task in a web browser: open sites, search, read, write, fill in forms, buy and book things'
)
const COMPUTER_USE = tool(
  'computer_use',
  'Use the apps on this computer the best way a person can: open, click, type, write, clean up'
)
const PICTURE = tool(
  'generate_image',
  'Make a picture from a description, in as much detail as asked'
)
const names = (tools: unknown[]): string[] =>
  tools.map((t) => (t as { function: { name: string } }).function.name)

describe('chat tool selection while the embedding model is unavailable', () => {
  it('offers the tools a request needs once the wait elapses instead of waiting for the download', async () => {
    const neverLoads = (): Promise<number[]> => new Promise(() => {})
    const started = Date.now()

    const result = await selectChatToolSchemas(
      'what is the weather in Pune?',
      [WEATHER, CALENDAR],
      [],
      {
        contextSize: 16_384,
        conversationId: 'chat-tool-selection-wait',
        embed: neverLoads,
        semanticWaitMs: 50
      }
    )

    expect(Date.now() - started).toBeLessThan(1_000)
    expect(names(result.tools)).toContain('weather_lookup')
  })

  it('does not hide a needed tool whose name the request never says while MiniLM loads', async () => {
    const neverLoads = (): Promise<number[]> => new Promise(() => {})
    const reminders = tool('reminders_create', 'Create a reminder in the Reminders app')

    const result = await selectChatToolSchemas(
      'nudge me to send the deck at 6pm today',
      [WEATHER, reminders],
      [],
      {
        contextSize: 16_384,
        conversationId: 'chat-tool-selection-loading',
        embed: neverLoads,
        semanticWaitMs: 50
      }
    )

    expect(names(result.tools)).toContain('reminders_create')
  })

  describe.each([
    ['still loading', (): Promise<number[]> => new Promise(() => {})],
    ['offline and missing', (): Promise<number[]> => Promise.reject(new Error('fetch failed'))]
  ])('%s', (state, embed) => {
    const offered = async (query: string): Promise<string[]> =>
      names(
        (
          await selectChatToolSchemas(query, [WEATHER, WEB_USE, COMPUTER_USE, PICTURE], [], {
            contextSize: 16_384,
            conversationId: `acting-${state}-${query}`,
            embed,
            semanticWaitMs: 50
          })
        ).tools
      )

    it.each([
      'Describe the history of bridges in as much detail as you can. Write at least 1500 words.',
      'Write a long essay about the history of coffee.',
      'What is the best way to clean a laptop screen?'
    ])('keeps a plain question in the chat: %s', async (query) => {
      const tools = await offered(query)
      expect(tools).not.toContain('web_use')
      expect(tools).not.toContain('computer_use')
      expect(tools).not.toContain('generate_image')
    })

    it.each([
      ['Book a table on opentable for tonight', 'web_use'],
      ['Order a phone case on amazon', 'web_use'],
      ['Open spotify and play some jazz', 'computer_use'],
      ['Draw a cat', 'generate_image'],
      ['Create 2 images for a noir comic book.', 'generate_image']
    ])('still offers the tool for: %s', async (query, name) => {
      expect(await offered(query)).toContain(name)
    })
  })

  it('leaves acting to the model in assistant mode while the embedding model is loading', async () => {
    const result = await selectChatToolSchemas(
      'what is a good cooking video on youtube?',
      [WEATHER, WEB_USE, COMPUTER_USE],
      [],
      {
        contextSize: 16_384,
        conversationId: 'assistant-loading',
        acting: true,
        embed: () => new Promise(() => {}),
        semanticWaitMs: 50
      }
    )
    expect(names(result.tools)).toEqual(expect.arrayContaining(['web_use', 'computer_use']))
  })

  it('still ranks by meaning when the embedding model answers in time', async () => {
    // Scheduling words share a dimension; nothing else does.
    const embed = async (text: string): Promise<number[]> =>
      /meeting|calendar|event|schedul/i.test(text) ? [1, 0] : [0, 1]

    const result = await selectChatToolSchemas(
      'am I free for a meeting at 3?',
      [WEATHER, CALENDAR],
      [],
      {
        contextSize: 16_384,
        conversationId: 'chat-tool-selection-semantic',
        embed,
        semanticWaitMs: 1_000
      }
    )

    expect(names(result.tools)).toContain('calendar_events')
  })
})

describe('chat tool selection for a file attached to the chat', () => {
  const READ_FILE = tool('read_file', 'Read a file on this computer: text, PDF or Word')
  const offeredTo = async (
    query: string,
    attachedFiles: string[],
    embed: (text: string) => Promise<number[]>
  ): Promise<string[]> =>
    names(
      (
        await selectChatToolSchemas(query, [READ_FILE, WEATHER], [], {
          contextSize: 16_384,
          attachedFiles,
          embed,
          semanticWaitMs: 50
        })
      ).tools
    )
  /** Hears only whether a text is about a file. */
  const hearsFiles = async (text: string): Promise<number[]> =>
    /file|document|\.txt/i.test(text) ? [1, 0] : [0, 1]
  const neverLoads = (): Promise<number[]> => new Promise(() => {})

  it.each([
    'Summarise this file in one sentence.',
    'Read the attached document and list the dates.',
    'Who wrote notes (1).txt?'
  ])('offers no folder tool to "%s", ranked or not', async (query) => {
    const attached = ['notes (1).txt']
    expect(await offeredTo(query, attached, hearsFiles)).not.toContain('read_file')
    expect(await offeredTo(query, attached, neverLoads)).not.toContain('read_file')
    expect(await offeredTo(query, [], hearsFiles)).toContain('read_file')
  })

  it('still offers it for another file on the disk', async () => {
    expect(
      await offeredTo('Read the file report.pdf in my Downloads', ['notes.txt'], hearsFiles)
    ).toContain('read_file')
  })
})

describe('chat tool selection for a file to write', () => {
  const WRITE_FILE = tool('write_file', 'Create or replace a text file on this computer')
  const neverLoads = (): Promise<number[]> => new Promise(() => {})
  const writes = async (query: string, attachedFiles: string[] = []): Promise<boolean> =>
    names(
      (
        await selectChatToolSchemas(query, [WRITE_FILE, WEATHER], [], {
          contextSize: 16_384,
          attachedFiles,
          embed: neverLoads,
          semanticWaitMs: 50
        })
      ).tools
    ).includes('write_file')

  it.each([
    'Create a file',
    'Create a text file',
    'Create a new file',
    'Please create a new text file for me'
  ])('offers it to "%s"', async (query) => expect(await writes(query)).toBe(true))

  it.each([
    'Write this to ~/work/notes.txt',
    'Save a summary as notes.txt',
    'Write this to "notes.txt"',
    'Write a summary of notes.txt to notes.txt'
  ])('offers it to "%s" when a file of that name is attached', async (query) =>
    expect(await writes(query, ['notes.txt'])).toBe(true)
  )

  it.each([
    'Write a long story about a fox.',
    'Create a new poem',
    'Create a new story about a fox',
    'Create a new logo',
    'Create a poem',
    'Write a new story',
    'Create a short text for a birthday card'
  ])('offers it to no text for the chat: "%s"', async (query) =>
    expect(await writes(query)).toBe(false)
  )
})

describe('Stop while the tools are being chosen', () => {
  it('ends the wait at once and keeps nothing on offer', async () => {
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 30)
    const started = Date.now()
    await selectChatToolSchemas('what is the weather in Pune?', [WEATHER, CALENDAR], [], {
      contextSize: 16_384,
      conversationId: 'stopped-while-routing',
      embed: () => new Promise(() => {}),
      semanticWaitMs: 20_000,
      signal: stop.signal
    })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(previousOfferedTools('stopped-while-routing')).toEqual([])
  })
})

describe('chat tool selection for a message that holds a link', () => {
  const READ_URL = tool(
    'read_url',
    'Fetch a web page and return its readable text. Use to read a specific URL (e.g. one from web_search). Requires network.'
  )
  const WEB_SEARCH = tool(
    'web_search',
    "Search the web and return the top results (title, URL, snippet). Use for current events or facts not in the user's memory. Requires network."
  )
  // MiniLM answers in time but finds nothing alike: every text gets its own direction.
  const unrelatedEmbed = (): ((text: string) => Promise<number[]>) => {
    const seen = new Map<string, number>()
    return async (text) => {
      if (!seen.has(text)) seen.set(text, seen.size)
      return Array.from({ length: 256 }, (_, i) => (i === seen.get(text) ? 1 : 0))
    }
  }

  it('offers read_url for a repository link the request never calls a URL', async () => {
    const result = await selectChatToolSchemas(
      'Hello, how are you doing? Can you explain what is being done in this repository: http://github.com/off-grid-ai/qwen4-phone',
      [WEATHER, WEB_SEARCH, READ_URL],
      [],
      {
        contextSize: 4_096,
        conversationId: 'chat-tool-selection-link',
        embed: unrelatedEmbed(),
        semanticWaitMs: 1_000
      }
    )

    expect(names(result.tools)).toContain('read_url')
    expect(result.protectedToolCount).toBeGreaterThanOrEqual(1)
  })

  it('offers read_url for a bare domain with a path', async () => {
    const result = await selectChatToolSchemas(
      'what does github.com/off-grid-ai/qwen4-phone do?',
      [WEATHER, READ_URL],
      [],
      {
        contextSize: 16_384,
        conversationId: 'chat-tool-selection-bare-link',
        embed: unrelatedEmbed(),
        semanticWaitMs: 1_000
      }
    )

    expect(names(result.tools)).toContain('read_url')
  })

  it('does not offer read_url for a dotted name that is not a web address', async () => {
    const result = await selectChatToolSchemas(
      'explain how the Node.js event loop handles file.txt reads',
      [WEATHER, READ_URL],
      [],
      {
        contextSize: 16_384,
        conversationId: 'chat-tool-selection-no-link',
        embed: unrelatedEmbed(),
        semanticWaitMs: 1_000
      }
    )

    expect(names(result.tools)).not.toContain('read_url')
  })
})
