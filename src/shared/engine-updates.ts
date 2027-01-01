/** The engines' updates as the screens show them. OGAI-E checks the store, downloads and installs. */
export type { EngineUpdateStatus } from 'ogai-e'

/** MLX, which runs models saved in Apple's MLX format and is added on request. */
export interface MlxEngineStatus {
  state: 'missing' | 'installing' | 'installed'
  /** While installing: the engine folder downloading first (when there is none), then MLX itself. */
  step?: 'engine' | 'mlx'
  /** How far that step is, 0 to 100. */
  percent?: number
  /** The engine folder waits for other engine downloads to finish before its own starts. */
  waiting?: boolean
  /** Why the last install failed. */
  error?: string
}
