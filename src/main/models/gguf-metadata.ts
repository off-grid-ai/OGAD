// What a model's chat template wires up: tool calling, and which thinking control it reads.
import { ggufChatTemplate } from 'ogai-e'
import { detectThinkingDialect, type ThinkingDialect } from '../llm/thinking-dialect'

export interface ChatTemplateTraits {
  tools: boolean
  reasoning: boolean
  /** Which thinking control the template reads. */
  thinking: ThinkingDialect
}

/** Whether a chat template wires up tool/function calling (the model can be handed tools). */
export function chatTemplateDeclaresTools(template: string): boolean {
  return /tool_call|tool_calls|\btools\b|tool_calling/i.test(template)
}

/** A GGUF's chat template traits. Null when the file has no template or can't be read: unknown, never "false". */
export function readGgufTemplateTraits(file: string): ChatTemplateTraits | null {
  const template = ggufChatTemplate(file)
  if (!template) return null
  const thinking = detectThinkingDialect(template)
  return { tools: chatTemplateDeclaresTools(template), reasoning: thinking !== 'none', thinking }
}
