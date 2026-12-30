import React from 'react'
import { CHAT_ENGINE_NAMES, type ChatEngine } from '@offgrid/models'

/** The engine a chat model runs on, wherever the model is named: the same model can be here for two of them. */
export function EngineTag({ engine }: { engine: ChatEngine }): React.JSX.Element {
  return (
    <span
      data-testid={`engine-tag-${engine}`}
      className="shrink-0 rounded-sm bg-neutral-800 px-1 text-[11px] text-neutral-400"
    >
      {CHAT_ENGINE_NAMES[engine]}
    </span>
  )
}
