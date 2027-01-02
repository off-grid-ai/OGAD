import { budgetTools, MAX_TOOL_TOKENS } from './tool-budget'
import { READ_ONLY_TOOLS } from '@offgrid/workspace'
import { untilStopped } from '../until-stopped'
import { namesAPlaceOnDisk, withAttachedFilesInHand } from './attached-file-words'
import { mergeStickyTools, previousOfferedTools, rememberOfferedTools } from './sticky-tool-set'

/**
 * How long a chat turn waits for MiniLM to download before offering every tool. A fresh install
 * has to fetch the model (~23MB) first, and offline it may never arrive; the turn must not stall.
 * The load keeps going in the background, so later turns route semantically.
 */
const SEMANTIC_ROUTING_WAIT_MS = 2_000
/** When MiniLM is already on disk the wait is only its load (a few seconds on a cold start). */
const LOCAL_ROUTING_MODEL_WAIT_MS = 20_000

// The routing model (Xenova/all-MiniLM-L6-v2, fp32 or quantized).
async function routingModelOnDisk(): Promise<boolean> {
  const { resolveTransformersPackage } = await import('../model-paths')
  const id = 'Xenova/all-MiniLM-L6-v2'
  return Boolean(
    resolveTransformersPackage(id, 'model.onnx') ??
    resolveTransformersPackage(id, 'model_quantized.onnx')
  )
}

const ROUTING_MODEL_LOADING = Symbol('routing model loading')

/**
 * A web address in the message: http(s)://..., www...., or a bare domain with a path
 * (github.com/org/repo). The path is required for a bare domain so "file.txt" or "Node.js"
 * do not count.
 */
const WEB_ADDRESS =
  /\bhttps?:\/\/\S+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*/i

/** Whether the message holds a web address, so read_url can open it. */
export function containsWebAddress(query: string): boolean {
  return WEB_ADDRESS.test(query)
}

const looksInFolders = (schema: unknown): boolean =>
  (READ_ONLY_TOOLS as ReadonlySet<unknown>).has(
    (schema as { function?: { name?: unknown } }).function?.name
  )

/** The semantic ranking, or ROUTING_MODEL_LOADING when MiniLM is still loading after the wait. */
function withinRoutingWait<T>(
  work: Promise<T>,
  waitMs: number
): Promise<T | typeof ROUTING_MODEL_LOADING> {
  // A late result or failure is dropped; the turn has already been routed.
  work.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const loading = new Promise<typeof ROUTING_MODEL_LOADING>((resolve) => {
    timer = setTimeout(() => resolve(ROUTING_MODEL_LOADING), waitMs)
  })
  return Promise.race([work, loading]).finally(() => clearTimeout(timer))
}

/**
 * Tools offered and kept through the budget whatever routing says: one the message names, the
 * project or memory scope's search, and read_url when the message holds a link. A message with a
 * link is about that page. "Explain this repository: github.com/..." shares no word with
 * read_url's description and MiniLM did not rank it, so the model got no tools and guessed the
 * page from its address.
 */
function isExplicitlyRequested(
  schema: unknown,
  query: string,
  scopeToolName: string | null
): boolean {
  const name = (schema as { function?: { name?: unknown } }).function?.name
  if (typeof name !== 'string') return false
  if (name === scopeToolName) return true
  if (name === 'read_url' && containsWebAddress(query)) return true
  return query.toLowerCase().includes(name.toLowerCase())
}

export async function selectChatToolSchemas(
  query: string | undefined,
  rawTools: unknown[],
  assistantRequiredTools: unknown[],
  options: {
    contextSize: number
    conversationId?: string
    projectId?: string
    allMemory?: boolean
    imageAvailable?: boolean
    /** Assistant mode: the model is told it can act, and decides when to. */
    acting?: boolean
    history?: { role: string; content: string }[]
    /** Names of the files attached to this chat: the model reads them in the chat, not on the disk. */
    attachedFiles?: readonly string[]
    /** The turn's stop signal: it ends the wait for the ranking. */
    signal?: AbortSignal
    /** The embedding model boundary; defaults to the app's local MiniLM. */
    embed?: (text: string) => Promise<number[]>
    semanticWaitMs?: number
  }
): Promise<{ tools: unknown[]; protectedToolCount: number; droppedCount: number }> {
  if (query === undefined) {
    return { tools: rawTools, protectedToolCount: assistantRequiredTools.length, droppedCount: 0 }
  }
  const imageAvailable = options.imageAvailable ?? false
  const inHand = (text: string): string =>
    withAttachedFilesInHand(text, options.attachedFiles ?? [])
  const asked = inHand(query)
  const history = (options.history ?? []).map((turn) => ({
    ...turn,
    content: inHand(turn.content)
  }))
  // Keep the tool payload within the model's context. llama-server inlines every
  // tool schema into the prompt AND compiles it to a grammar, so a big connector
  // set can blow past the context window and 400 the whole turn. Budget to a
  // fraction of the effective context (leaving room for system + history +
  // answer); prune verbose schemas first, drop connector tools only if needed.
  // Route every enabled built-in and connector through local MiniLM. The older
  // path ranked connectors only, and only when there were at least two of them;
  // all built-ins were sent on every turn. Selection now runs for any non-empty
  // catalog and sends only the tools pertinent to this message. If MiniLM cannot
  // load, the lexical fallback fails closed to direct matches.
  let relevantTools: unknown[] = []
  let rankedByMiniLM = false
  if (rawTools.length > 0) {
    const { selectRelevantTools, terms } = await import('./tool-ranking')
    const lexicalTools = selectRelevantTools(asked, rawTools)
    const namedTool = rawTools.some((schema) => {
      const name = (schema as { function?: { name?: unknown } }).function?.name
      return typeof name === 'string' && query.toLowerCase().includes(name.toLowerCase())
    })
    // An explicit tool name needs no semantic ranking. If image generation is unavailable,
    // an explicit generate_image request cannot be routed to that missing tool.
    const unavailableImageTool = !imageAvailable && /\bgenerate_image\b/i.test(query)
    if (!namedTool && !unavailableImageTool) {
      try {
        let embed = options.embed
        let embedMany: ((texts: string[]) => Promise<number[][]>) | undefined
        if (!embed) {
          const { embeddings } = await import('../embeddings')
          const many = (texts: string[]): Promise<number[][]> =>
            embeddings.embed(texts, { interactive: true })
          embedMany = many
          embed = async (t: string): Promise<number[]> => (await many([t]))[0] ?? []
        }
        const { contextualToolRoutingText, selectRelevantToolsSemantic } =
          await import('./tool-embedding-ranking')
        const routingText = contextualToolRoutingText(asked, history)
        const waitMs =
          options.semanticWaitMs ??
          ((await routingModelOnDisk()) ? LOCAL_ROUTING_MODEL_WAIT_MS : SEMANTIC_ROUTING_WAIT_MS)
        const ranking = selectRelevantToolsSemantic(
          routingText,
          rawTools,
          embedMany ? { embed, embedMany } : { embed },
          asked
        )
        const ranked =
          (await untilStopped(withinRoutingWait(ranking, waitMs), options.signal)) ??
          ROUTING_MODEL_LOADING
        // While MiniLM is still loading (a fresh install downloads it first), offer every tool as
        // 0.0.55-beta.114 did; the budget below still trims the set to fit the context. Words
        // alone would hide tools a request needs ("remind me" never names reminders_create).
        relevantTools = ranked === ROUTING_MODEL_LOADING ? rawTools : ranked
        rankedByMiniLM = ranked !== ROUTING_MODEL_LOADING
      } catch {
        // The direct-match selection below remains available offline, and while MiniLM loads.
      }
    }
    // Shared words decide in full only when MiniLM could not rank: offline, or when the user named
    // a tool. Once MiniLM has ranked, a word shared with a description adds nothing - a long
    // request shares "create", "add" or "click" with most tools, and those matches put web_use,
    // computer_use and generate_image back on an HTML request. A request holding every word of a
    // tool's name still asks for it: "Read the supplied web addresses... URL" is read_url.
    const requestTerms = new Set(terms(asked))
    const namedByWords = (tool: unknown): boolean => {
      const name = (tool as { function?: { name?: unknown } }).function?.name
      const nameTerms = typeof name === 'string' ? terms(name.replace(/_/g, ' ')) : []
      return nameTerms.length > 0 && nameTerms.every((term) => requestTerms.has(term))
    }
    let wordTools = rankedByMiniLM ? lexicalTools.filter(namedByWords) : lexicalTools
    if (!rankedByMiniLM && !namedTool) {
      // A tool with example requests takes the turn over (it opens a browser, moves the mouse, makes
      // a picture), so its examples decide, MiniLM or not. One word shared with its description sent
      // "Write a long essay about coffee" to web_use, and "draw a cat" shared none and got no tool.
      const { toolIntentExamples, toolIntentsByWords } = await import('./tool-intent')
      const intended = await toolIntentsByWords(asked)
      const toolName = (tool: unknown): string =>
        (tool as { function?: { name?: string } }).function?.name ?? ''
      const allowed = (tool: unknown): boolean =>
        options.acting || !toolIntentExamples(toolName(tool)) || namedByWords(tool)
      wordTools = [
        ...rawTools.filter((tool) => intended.has(toolName(tool))),
        ...wordTools.filter((tool) => allowed(tool) && !intended.has(toolName(tool)))
      ]
      relevantTools = relevantTools.filter(allowed)
      // "Read" and "find" alone say nothing about the disk when the file is attached.
      if (options.attachedFiles?.length && !namesAPlaceOnDisk(asked)) {
        wordTools = wordTools.filter((tool) => !looksInFolders(tool))
        relevantTools = relevantTools.filter((tool) => !looksInFolders(tool))
      }
    }
    relevantTools = [...wordTools, ...relevantTools.filter((tool) => !wordTools.includes(tool))]
  }
  const scopeToolName = options.projectId
    ? 'search_knowledge_base'
    : options.allMemory
      ? 'search_memory'
      : null
  const explicitlyNamedTools = rawTools.filter((schema) =>
    isExplicitlyRequested(schema, query, scopeToolName)
  )
  if (explicitlyNamedTools.length) {
    const explicitNames = new Set(explicitlyNamedTools)
    relevantTools = [
      ...explicitlyNamedTools,
      ...relevantTools.filter((schema) => !explicitNames.has(schema))
    ]
  }
  // Required tools are offered whatever the routing says (the browser extension's agent mode acts
  // on the page in front of it). Desktop chat requires none: MiniLM offers acting tools when the
  // request is for them (tool-intent examples); always offering them sent "Make a particle
  // playground in one HTML file" to web_use.
  if (assistantRequiredTools.length) {
    const acting = new Set(assistantRequiredTools)
    relevantTools = [...assistantRequiredTools, ...relevantTools.filter((t) => !acting.has(t))]
  }
  if (!/\bbrave\b/i.test(query)) {
    const hasPrimarySearch = relevantTools.some(
      (schema) => (schema as { function?: { name?: unknown } }).function?.name === 'web_search'
    )
    if (hasPrimarySearch) {
      relevantTools = relevantTools.filter(
        (schema) => (schema as { function?: { name?: unknown } }).function?.name !== 'brave_search'
      )
    }
  }
  const protectedToolCount =
    explicitlyNamedTools.length +
    assistantRequiredTools.filter((t) => !explicitlyNamedTools.includes(t)).length
  const ctx = options.contextSize
  // Cap tool tokens in ABSOLUTE terms too, not just as a fraction of context:
  // llama-server re-processes the entire tool prompt every tool round (gemma-4's
  // sliding-window attention defeats the prompt cache), so on CPU-only inference a
  // large tool payload dominates latency. ~4k keeps a useful connector set while
  // roughly halving per-round prompt cost vs the old 45%-of-a-big-context budget.
  const toolBudget = Math.max(1024, Math.min(Math.floor(ctx * 0.4), MAX_TOOL_TOKENS))
  // Tools sit in the system message, ahead of the history: keep earlier turns' tools in place
  // so the server reuses its prompt cache. Start fresh only when the kept set no longer fits.
  const stickyTools = mergeStickyTools(
    previousOfferedTools(options.conversationId),
    relevantTools,
    rawTools
  )
  const stickyFits =
    budgetTools(stickyTools, toolBudget, stickyTools.length).estTokens <= toolBudget
  if (stickyFits) relevantTools = stickyTools
  const budgeted = budgetTools(
    relevantTools,
    toolBudget,
    stickyFits ? relevantTools.length : protectedToolCount
  )
  if (!options.signal?.aborted) rememberOfferedTools(options.conversationId, budgeted.tools)
  if (budgeted.pruned || budgeted.droppedCount) {
    console.warn(
      `[tools] context budget ${toolBudget} tok: pruned schemas${budgeted.droppedCount ? `, dropped ${budgeted.droppedCount} connector tool(s)` : ''} to fit (final ~${budgeted.estTokens} tok)`
    )
  }
  return { tools: budgeted.tools, protectedToolCount, droppedCount: budgeted.droppedCount }
}
