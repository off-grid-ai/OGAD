// The files an installed chat model loads from, as this computer has them now.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { resolveModelReference } from '../model-paths'
import type { ChatModelFiles } from './ogai-server'

function existing(reference: string): string | undefined {
  const file = resolveModelReference(reference)
  return path.isAbsolute(file) && existsSync(file) ? file : undefined
}

/** Null when it is not a chat model, or its weights are not here. */
export async function installedChatFiles(modelId: string): Promise<ChatModelFiles | null> {
  const { resolveChatModelFiles } = await import('../models-manager')
  const resolved = await resolveChatModelFiles(modelId)
  if ('error' in resolved) return null
  const { primary, mmproj } = resolved.files
  const main = existing(primary)
  const projector = mmproj ? existing(mmproj) : undefined
  return main ? { path: main, ...(projector ? { projector } : {}) } : null
}
