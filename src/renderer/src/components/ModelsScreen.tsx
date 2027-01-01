import { modelShowsOnTab } from '../../../shared/model-settings-rules'
import { MODEL_UNSUPPORTED_REASON } from '../../../shared/model-support'
import {
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { ToastContext } from '../hooks/useToast'
import { isDecisionModel, useTaskRoles } from '../lib/task-roles'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { Segmented } from '@offgrid/operator-ui/operator/segmented'
import {
  Progress,
  ProgressIndicator,
  ProgressTrack
} from '@offgrid/operator-ui/operator/coss/progress'
import { AnimatedNumber } from '@offgrid/operator-ui/operator/motion/animated-number'
import { TextShimmer } from '@offgrid/operator-ui/operator/text-shimmer'
import { Section } from '@offgrid/operator-ui/operator/experience'
import { PageShell } from './PageShell'
import { Badge } from '@offgrid/operator-ui/operator/coss/badge'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from '@offgrid/operator-ui/operator/coss/empty'
import { Card } from '@offgrid/operator-ui/operator/coss/card'
import { Skeleton } from '@offgrid/operator-ui/operator/coss/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@offgrid/operator-ui/operator/coss/table'
import { AnimatedBackground } from '@offgrid/operator-ui/operator/motion/animated-background'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput
} from '@offgrid/operator-ui/operator/coss/input-group'
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue
} from '@offgrid/operator-ui/operator/coss/select'
import { Button } from '@offgrid/operator-ui/operator/coss/button'
import { GlyphSwap, IconTip } from './IconTip'
import {
  IconDownload,
  IconCircleCheck,
  IconLoader2,
  IconSearch,
  IconX,
  IconTrash,
  IconUpload,
  IconInfoCircle,
  IconExternalLink,
  IconDatabase,
  IconStarFilled,
  IconClock,
  IconLayoutGrid,
  IconList,
  IconRefresh,
  IconSettings
} from '@tabler/icons-react'
import { StoragePanel } from './setup/StoragePanel'
import { ModelCapabilityIcons } from './ModelCapabilityIcons'
import { SidePanel } from './SidePanel'
import { deviceNoun } from '@renderer/lib/device'
import { collectTags, matchesAllTags, toggleTag } from '@renderer/lib/model-tag-filter'
import { companionDownloadLabel } from '@renderer/lib/download-label'
import { formatTransferSpeed } from '@offgrid/sync'
import { projectProgress } from '@offgrid/ui'
import { downloadTimeRemaining } from '@renderer/lib/download-progress'
import { formatParams, isModelWeightFile, modelFileGuidance } from '@renderer/lib/model-summary'
import {
  modelSettingsTabForKind,
  openModelSettingsPanel,
  supportsModelSettings
} from '@renderer/lib/model-settings-panel'
import { catalogFitTier, type FitTier, fitLabel } from '../../../shared/model-fit'
import { confirmDialog, noticeDialog } from '@renderer/lib/confirm-dialog'
import {
  deleteModelDialog,
  loadModelAnywayDialog,
  modelImportFailedNotice,
  modelRemoveFailedNotice,
  trashExternalModelDialog
} from '@renderer/lib/confirm-dialog-copy'
import {
  filterAndSort,
  parseParamCount,
  CREDIBILITY_OPTIONS,
  HELPER_WORDS,
  modelStanding,
  modelStory,
  smartestThatFits,
  SORT_OPTIONS,
  determineCredibility,
  hasActiveFilters,
  initialFilterState,
  recommendedImageModelId,
  collapseQuantizations,
  huggingFaceRepoFor,
  isOffGridHfRepo,
  pickMediaForDevice,
  pickModelsForDevice,
  quickOnProcessor,
  desktopImagePicks,
  baseModelKey,
  mtpHeadForModel,
  CHAT_ENGINES,
  CHAT_ENGINE_NAMES,
  modelFamilyKey,
  modelDisplayName,
  type ChatEngine,
  type FilterState,
  type Credibility,
  type ModelKind
} from '@offgrid/models'
import {
  useModelDownloadProgress,
  type ModelDownloadProgressEvent
} from '@renderer/hooks/useModelDownloadProgress'
import {
  internalTabFromSubroute,
  internalTabRoutes,
  internalTabSubroute
} from '@renderer/lib/internal-tab-route'
import offGridLogo from '@/assets/logo.png'
import { useRendererEntitlement } from '../bootstrap/useRendererEntitlement'
import { VideoProUpsell } from './VideoProUpsell'
import { BoostPromo } from './BoostPromo'
import { ConsumerIndex } from './ConsumerIndex'
import {
  chatEngineOfModel,
  engineModelSource,
  type EngineVersion
} from '../../../shared/engine-model-id'
import { EngineTag } from './EngineTag'
import { ModelSizes, type SizeState } from './ModelSizes'
import { FasterAnswersLater } from './FasterAnswersCard'
import { ModelStory } from './ModelStory'
import { storyLine } from '@renderer/lib/model-story-line'
import { modelPage, modelSizes, type ModelSize } from '../lib/model-sizes'
import { flow } from '@renderer/lib/analytics'
import { useUiAnimations } from '@renderer/ui-animations'

function Sel({
  value,
  onChange,
  options,
  allLabel,
  prefix
}: {
  value: string
  onChange: (v: string) => void
  options: readonly { key: string; label: string }[]
  allLabel?: string
  prefix?: string
}): React.JSX.Element {
  const items = allLabel ? [{ key: 'all', label: allLabel }, ...options] : [...options]
  const labelFor = (key: string): string =>
    (items.find((o) => o.key === key) ?? items[0])?.label ?? ''
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next != null) onChange(next)
      }}
      items={items.map((o) => ({ value: o.key, label: o.label }))}
    >
      <SelectTrigger
        size="sm"
        aria-label={prefix ? prefix.replace(/:\s*$/, '') : (allLabel ?? labelFor(value))}
        className="min-h-0 w-auto min-w-0 gap-1 rounded px-2 py-1 text-xs sm:min-h-0 sm:text-xs"
      >
        <SelectValue>{(key: string) => `${prefix ?? ''}${labelFor(key)}`}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {items.map((o) => (
          <SelectItem key={o.key} value={o.key} className="text-xs sm:text-xs">
            {o.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  )
}

interface ModelFile {
  name: string
  url: string
  sizeBytes?: number
  role?: string
}
interface DownloadableModelFile {
  fileName: string
  quant: string
  sizeBytes: number
  mmproj?: { fileName: string; sizeBytes?: number }
}
interface ModelEntry {
  id: string
  sourceModelId?: string
  name: string
  kind: ModelKind
  org?: string
  description?: string
  params?: number
  minRamGb?: number
  isNew?: boolean
  files: ModelFile[]
  imageModes?: string[]
  videoModes?: string[]
  tags?: string[]
  releaseDate?: string
  quant?: string
  /** Another quantization of this catalog model (one card; the size is picked in the side panel). */
  quantOf?: string
  quantLabel?: string
  availability?: 'ready' | 'coming_soon'
  availabilityNote?: string
  grounder?: boolean
  remoteServerId?: string
  remoteModelId?: string
  publicScore?: number
  quality?: number
  activeParams?: number
  supersededBy?: string
  nonCommercial?: boolean
  /** Bytes a download still needs when some of its files (a shared encoder or VAE) are on disk. */
  missingBytes?: number
  /** Which of its files are on disk already, when some are (brought by another model). */
  onDiskFiles?: string[]
  minLlamaBuild?: number
  /** Listed by this app's own code, not the recommended catalog: never a Fast, Balanced or Best pick. */
  appOnly?: boolean
}
/** What a Hugging Face search adds to a card: other uploads of the model, an MTP head, a newer model. */
interface SearchExtras {
  variants?: string[]
  hasMtp?: boolean
  newer?: string
  /** The model Hugging Face says this one was made from. */
  madeFrom?: string
}
/** A card's model: one catalog entry, with every quantization of it when there is more than one. */
type ShownModel = ModelEntry & {
  quantOptions?: ModelEntry[]
  madeFrom?: string
  downloads?: number
  likes?: number
}

const isChatKind = (kind: ModelKind): boolean => kind === 'text' || kind === 'vision'

/** "Everyday helper", for a chat model we scored. */
function helperName(m: ModelEntry & SearchExtras): string | null {
  if (!isChatKind(m.kind) || m.remoteServerId) return null
  const story = modelStory(m.sourceModelId ?? m.id, m.madeFrom)
  return story.kind === 'known' ? HELPER_WORDS[story.level].name : null
}

interface UseCase {
  id: string
  label: string
  blurb: string
  match: (m: { params?: number; kind?: string }) => boolean
}
const USE_CASES: UseCase[] = [
  { id: 'all', label: 'All', blurb: '', match: () => true },
  {
    id: 'general',
    label: 'General',
    blurb: 'Everyday questions, drafting, and brainstorming.',
    match: () => true
  },
  {
    id: 'coding',
    label: 'Coding',
    blurb: 'Code generation — larger models reason better.',
    match: (m) => (m.params ?? 0) >= 4
  },
  {
    id: 'writing',
    label: 'Writing',
    blurb: 'Long-form drafting — long context helps.',
    match: (m) => (m.params ?? 0) >= 2
  },
  {
    id: 'legal',
    label: 'Legal',
    blurb: `Dense docs, careful reasoning. A local model keeps your documents on your ${deviceNoun()}.`,
    match: (m) => (m.params ?? 0) >= 7
  },
  {
    id: 'vision',
    label: 'Reads photos',
    blurb: 'Understand photos, screenshots, documents.',
    match: (m) => m.kind === 'vision'
  },
  {
    id: 'lightweight',
    label: 'Lightweight',
    blurb: 'Fast, low-memory — for modest machines.',
    match: (m) => (m.params ?? 0) <= 4
  }
]

// Catalog tags a card does not show: fit and size are said by the fit chip, "Recommended" by the
// picks row, and ranking labels and release years say nothing a person can act on.
const NOISE_TAG = /tight|risky|fit|challenger|^large$|^recommended$|^\d{4}$/i

function fmtReleaseDate(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
}

/** Kev releases (jaredpalmer/kev-4b, kev-9b): SafeTensors packages, not GGUF repositories. */
const isKevModel = (id: string): boolean => id.startsWith('jaredpalmer/kev-')

const COUNT_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']

/** What a Kev release is made of, read from its own files: its base, how many shards, the sizes. */
function kevFormat(m: { params?: number; files: ModelFile[] }): {
  base: string
  chat: string
  shards: string
  baseSize: string
  adapterSize: string
} {
  const baseFiles = m.files.filter((file) => file.name.includes('/base/'))
  const shards = baseFiles.filter((file) =>
    /model\.safetensors-\d+-of-\d+\.safetensors$/.test(file.name)
  ).length
  const bytes = (files: ModelFile[]): number =>
    files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
  const repo = baseFiles
    .map((file) => /huggingface\.co\/[^/]+\/([^/]+)\/resolve\//.exec(file.url)?.[1])
    .find(Boolean)
  return {
    base: repo ?? `Qwen3.5-${m.params ?? ''}B-Base`,
    chat: `Qwen 3.5 ${m.params ?? ''}B`,
    shards: `${COUNT_WORDS[shards] ?? shards} SafeTensors file${shards === 1 ? '' : 's'}`,
    baseSize: `${(bytes(baseFiles) / 1e9).toFixed(2)} GB`,
    adapterSize: `${Math.round(bytes(m.files.filter((file) => file.name.includes('/checkpoint-'))) / 1e6)} MB`
  }
}

function featureRank(
  m: { id?: string; sourceModelId?: string; credibility?: string; tags?: string[] },
  recommendedId?: string | null
): number {
  // The model recommended for THIS machine's RAM sorts to the very top (above a
  // plain 'Fast' pick). Then distilled few-step models (tagged "Fast") render in
  // ~30s vs ~100s, so surface them next. Then our own org's models, then the rest.
  if (recommendedId && m.id === recommendedId) return -1
  if (m.tags?.some((t) => /^fast/i.test(t))) return 0
  if (m.credibility !== 'offgrid') return 2
  return 1
}

const MODE_LABELS: Record<string, string> = {
  txt2img: 'Text→Image',
  img2img: 'Image→Image',
  'text-to-video': 'Text to video',
  'image-to-video': 'Image to video'
}

/** What the card needs to describe a download honestly: one percent for the WHOLE job, the bytes
 *  behind it, which file is in flight and how many the job has, and why it failed if it did. */
interface DownloadCardProgress {
  percent: number
  status?: string
  currentFile?: string
  error?: string
  downloadedMB?: string
  totalMB?: string
  downloadedBytes?: number
  totalBytes?: number
  bytesPerSecond?: number
  waiting?: string
  fileIndex?: number
  fileCount?: number
}

function withoutProgressEntry(
  progress: Record<string, DownloadCardProgress>,
  modelId: string
): Record<string, DownloadCardProgress> {
  const next = { ...progress }
  delete next[modelId]
  return next
}

/**
 * A byte count at human scale, in decimal GB - the ONE size rule on this screen.
 *
 * It was two. The card's meta line divided bytes by 1e9 and the progress line divided megabytes by
 * 1024, so the same file was printed twice on one card in two different units under one label:
 * "25.4GB" above "23.7 GB". Decimal is the correct half - sizeBytes comes from Hugging Face, and
 * that is the number the publisher quotes - so the progress line was the one that lied.
 *
 * Below a gigabyte, MB reads better than "0.4 GB".
 */
function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`
}

/**
 * The progress feed counts in MEBIbytes (1024 * 1024), which is why dividing it by 1024 produced
 * 23.7 for the same 25.4 GB file the meta line described. Convert to bytes on the way in, then the
 * one rule above decides how it reads.
 */
const BYTES_PER_MIB = 1024 * 1024

function formatTransferred(megabytes: string): string {
  const mib = Number(megabytes)
  if (!Number.isFinite(mib)) return `${megabytes} MB`
  return formatSize(mib * BYTES_PER_MIB)
}

/** What part of the model is moving right now, as a quiet tail on the progress line. Empty for the
 *  ordinary single-file case, where naming it adds words and no information. */
function downloadPartLabel(prog: DownloadCardProgress): string {
  const companion = companionDownloadLabel(prog.currentFile)
  if (companion) return `· adding ${companion}`
  if ((prog.fileCount ?? 0) > 1) return `· file ${prog.fileIndex} of ${prog.fileCount}`
  return ''
}

/** Plain words for a download that failed. You need two things from this line: what happened, and
 *  whether trying again is worth it. The raw engine string stays in the title attribute, where it
 *  helps a bug report without shouting at everyone else. */
function downloadFailureText(error?: string): string {
  if (!error) return 'The download did not start.'
  if (error.startsWith('interrupted')) return 'The download stopped before it finished.'
  if (error === 'unknown model') return 'This model is not available to download.'
  if (/EPERM|operation not permitted|blocked access/i.test(error))
    return 'macOS blocked access to the model folder.'
  if (/model folder is unavailable/i.test(error)) return 'The model folder cannot be reached.'
  return error
}

/** The one control that fixes a failed download, when one exists. */
type FailureFix = 'privacy' | 'folder' | null
function downloadFailureFix(error?: string): FailureFix {
  if (!error) return null
  if (/EPERM|operation not permitted|blocked access/i.test(error)) return 'privacy'
  if (/model folder is unavailable|disk space/i.test(error)) return 'folder'
  return null
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = (window as any).api

// The collections chapter's motion: one spring for cards and rows arriving, leaving and reflowing.
const COLLECTION_SPRING = { type: 'spring', stiffness: 380, damping: 32 } as const
const COLLECTION_EASE = [0.16, 1, 0.3, 1] as const
const RISE = {
  initial: { opacity: 0, y: 8 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: -6 },
  transition: { duration: 0.35, ease: COLLECTION_EASE }
}
const ACTIVE_RING =
  'shadow-[inset_0_0_0_1px_rgb(var(--og-rgb-primary)/0.55),0_0_28px_-10px_rgb(var(--og-rgb-primary)/0.8)]'
const MotionRow = motion.create(TableRow)

/** Off Grid AI's own conversions (huggingface.co/off-grid-ai) carry its mark beside the name. */
function isOffGridModel(id: string): boolean {
  return isOffGridHfRepo(id)
}

// A list here scrolls up and down only. At a zoom like 144% its content rounds to a fraction of a pixel wider than the
// list, and that alone drew a scroll bar along the bottom.
const LIST_SCROLL = 'flex-1 overflow-x-hidden overflow-y-auto'
// A model card needs about 200 px to show its name and facts: a narrow window gets fewer columns, not thinner cards.
const CARD_GRID = 'grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4'
/** The three picks side by side, or one under the other. */
const PICK_GRID = 'grid grid-cols-1 gap-2 md:grid-cols-3'

export function ModelsScreen({
  navigationSubroute,
  onNavigateSubroute
}: {
  navigationSubroute?: string | null
  onNavigateSubroute?: (subroute: string | null) => void
} = {}): React.JSX.Element {
  const [kinds, setKinds] = useState<string[]>([])
  const [models, setModels] = useState<ModelEntry[]>([])
  // False until the first catalog answer, so the grid draws its shape instead of "no match".
  const [catalogLoaded, setCatalogLoaded] = useState(false)
  const [view, setView] = useState<'grid' | 'list'>('grid')
  const reducedMotion = useReducedMotion()
  const hoverMotion = useUiAnimations() && !reducedMotion
  const [installed, setInstalled] = useState<string[]>([])
  // Video is Pro: free users see the upsell on the Video tab instead of video models.
  const { isPro } = useRendererEntitlement()
  // Search (embedding) models on disk, from the Storage numbers main already computes.
  const [embeddingInstalled, setEmbeddingInstalled] = useState<Set<string>>(new Set())
  const loadEmbeddingInstalled = (): void => {
    void Promise.resolve(api.getStorageInfo?.()).then(
      (info?: { models?: { id: string; kind?: string }[] }) =>
        setEmbeddingInstalled(
          new Set((info?.models ?? []).filter((m) => m.kind === 'embedding').map((m) => m.id))
        )
    )
  }
  // Per-model optional companion readiness from the backend (derived from files + disk).
  // Drives repair actions for projectors and DFlash draft models.
  const [visionSt, setVisionSt] = useState<
    Record<
      string,
      {
        supportsVision: boolean
        projectorInstalled: boolean
        supportsDflash?: boolean
        supportsMtp?: boolean
        mtpInstalled?: boolean
        dflashInstalled?: boolean
        unsupported?: boolean
      }
    >
  >({})
  const refreshVision = (): void => {
    void api.getModelVisionStatus?.().then((s) => setVisionSt(s ?? {}))
  }
  const initialRequestedKind = useRef<string | null>(null)
  const [activeKind, setActiveKind] = useState<string>(() => {
    const requested = window.sessionStorage.getItem('offgrid:models:initial-kind')
    window.sessionStorage.removeItem('offgrid:models:initial-kind')
    initialRequestedKind.current = requested
    return requested || internalTabFromSubroute('models', navigationSubroute ?? null).id
  })
  const selectKind = useCallback(
    (kind: string): void => {
      setActiveKind(kind)
      onNavigateSubroute?.(internalTabSubroute('models', kind))
    },
    [onNavigateSubroute]
  )
  useEffect(() => {
    if (!onNavigateSubroute) return
    if (initialRequestedKind.current) {
      onNavigateSubroute(internalTabSubroute('models', initialRequestedKind.current))
      initialRequestedKind.current = null
      return
    }
    setActiveKind(internalTabFromSubroute('models', navigationSubroute ?? null).id)
  }, [navigationSubroute, onNavigateSubroute])
  const [progress, setProgress] = useState<Record<string, DownloadCardProgress>>({})
  // Active model ids across ALL modalities (chat + image/voice/transcription) —
  // one truth from the backend; the UI never re-derives "active" per kind.
  const [activeIds, setActiveIds] = useState<Set<string>>(new Set())
  const isActive = (id: string): boolean => activeIds.has(id)
  // The task models' lineups and each model's roles (Tasks tab), from the same view main builds.
  const [taskRoles, reloadTaskRoles] = useTaskRoles()
  const refreshActive = (): void => {
    void api.getActiveModelIds?.().then((ids: string[]) => setActiveIds(new Set(ids)))
    void reloadTaskRoles()
  }
  const [switching, setSwitching] = useState<string | null>(null)
  const [switchError, setSwitchError] = useState<string | null>(null)
  const [ramGb, setRamGb] = useState<number | null>(null)
  const [processorOnly, setProcessorOnly] = useState(false)
  const [importing, setImporting] = useState(false)
  const [checkingCatalog, setCheckingCatalog] = useState(false)
  const [embeddingChoices, setEmbeddingChoices] = useState<{
    active: string
    models: Array<{ id: string; name: string; detail: string; badge?: string }>
  } | null>(null)
  const toast = useContext(ToastContext)
  // The list itself reloads through models:inventory-changed when the check finds a change.
  const checkForNewModels = async (): Promise<void> => {
    setCheckingCatalog(true)
    try {
      const result: { status: string; newModels: number } = await api.checkForNewModels()
      toast?.showToast(
        result.status === 'failed'
          ? { message: "Couldn't check for new models", tone: 'error', code: 'model_check_failed' }
          : result.newModels > 0
            ? {
                message: `${result.newModels} new model${result.newModels === 1 ? '' : 's'}`,
                tone: 'success'
              }
            : result.status === 'updated'
              ? { message: 'Models updated', tone: 'success' }
              : { message: 'Up to date', tone: 'neutral' }
      )
    } catch {
      toast?.showToast({
        message: "Couldn't check for new models",
        tone: 'error',
        code: 'model_check_failed'
      })
    } finally {
      setCheckingCatalog(false)
    }
  }
  const [useCase, setUseCase] = useState('all')
  // Capability-tag filter (Light / Photoreal / Fast / Anime …). A model must carry
  // every selected tag. Reset when the tab changes so stale tags don't hide the list.
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  useEffect(() => {
    setSelectedTags([])
  }, [activeKind])
  // A media kind's setup funnel opens with its tab; the download reports the later steps.
  useEffect(() => {
    const setup =
      activeKind === 'image'
        ? 'image_setup'
        : activeKind === 'video'
          ? 'video_setup'
          : activeKind === 'voice' || activeKind === 'transcription'
            ? 'voice_setup'
            : null
    if (!setup) return
    flow.start(setup)
    flow.step(setup, 'opened')
  }, [activeKind])
  useEffect(() => {
    if (activeKind === 'embedding') {
      void api.getEmbeddingModelChoices().then(setEmbeddingChoices)
      loadEmbeddingInstalled()
      const unsubscribe = api.onEmbeddingRebuildStatusChanged?.(
        (status: { phase: string; error?: string }) => {
          if (status.phase === 'done' || status.phase === 'error' || status.phase === 'restored') {
            void api.getEmbeddingModelChoices().then(setEmbeddingChoices)
            // The app-wide rebuild notice owns terminal recovery errors.
            setSwitchError(null)
          }
        }
      )
      return () => unsubscribe?.()
    }
    return undefined
  }, [activeKind])
  const chooseEmbedding = async (id: string): Promise<void> => {
    setSwitching(id)
    setSwitchError(null)
    const reportError = (error: unknown): void => {
      console.error('Embedding model change failed:', error)
      const message = error instanceof Error ? error.message : String(error)
      setSwitchError(
        /^(Another embedding model change is in progress\.|Index rebuild is in progress\.)$/.test(
          message
        )
          ? message
          : 'Could not change the embedding model. Choose another embedding model, then try again.'
      )
    }
    try {
      const result = (await api.chooseEmbeddingModel(id)) as { success?: boolean; error?: string }
      if (result.success)
        setEmbeddingChoices((current) => {
          if (!current) return current
          const found = hfResults.find((item) => item.id === id)
          return {
            active: id,
            models: current.models.some((model) => model.id === id)
              ? current.models
              : [
                  ...current.models,
                  {
                    id,
                    name: found?.name ?? modelDisplayName(id) ?? id,
                    detail: id,
                    badge: 'Your model'
                  }
                ]
          }
        })
      else if (result.error) reportError(result.error)
    } catch (error) {
      reportError(error)
    } finally {
      setSwitching(null)
    }
  }
  const [detail, setDetail] = useState<ShownModel | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  // Models past this device's ceiling stay out of the list until asked for.
  const [showTooBig, setShowTooBig] = useState(false)
  // Downloads started here switch to their model when they finish; repairs of an installed model don't.
  // id → the tab it was downloaded from, which decides the slot it takes.
  const switchWhenReady = useRef(new Map<string, string>())
  const [ready, setReady] = useState<{ id: string; name: string; chat: boolean } | null>(null)
  const [hfResults, setHfResults] = useState<
    ({
      id: string
      name: string
      org: string
      downloads?: number
      likes?: number
      lastModified?: string
      credibility?: string
      params?: number
    } & Pick<ModelEntry, 'activeParams'> &
      SearchExtras)[]
  >([])
  const [searching, setSearching] = useState(false)
  const [detailFiles, setDetailFiles] = useState<DownloadableModelFile[]>([])
  const detailFileGuidance = useMemo(
    () => modelFileGuidance(detailFiles, ramGb),
    [detailFiles, ramGb]
  )
  const [detailFilesLoading, setDetailFilesLoading] = useState(false)
  const [detailFilesError, setDetailFilesError] = useState<string | null>(null)
  /** The open model for this computer's other engines (MLX, LiteRT). */
  const [engineVersions, setEngineVersions] = useState<EngineVersion[]>([])
  /** The engine picked on the open model's page. */
  const [pickedEngine, setPickedEngine] = useState<ChatEngine | null>(null)
  /** The engines this computer runs beside llama.cpp, which the list can be filtered by. */
  const [otherEngines, setOtherEngines] = useState<ChatEngine[]>([])
  const [engineFilter, setEngineFilter] = useState<'all' | ChatEngine>('all')
  /** The models that have the filtered engine, by family: null until Hugging Face answers. */
  const [engineFamilies, setEngineFamilies] = useState<ReadonlySet<string> | null>(null)
  const [chosenVariants, setChosenVariants] = useState<Record<string, string>>({})
  const [filterState, setFilterState] = useState<FilterState>(initialFilterState)
  const [sizeBucket, setSizeBucket] = useState<number | null>(null)
  const SIZE_BUCKETS = [2, 4, 6, 8, 16] as const

  const openDetail = useCallback(
    (m: ShownModel) => {
      setEngineVersions([])
      setDetailFiles([])
      setDetailFilesError(null)
      setDetailFilesLoading(true)
      // A list filtered by engine opens its models on that engine.
      setPickedEngine(engineFilter === 'all' ? null : engineFilter)
      setDetail(m)
    },
    [engineFilter]
  )

  useEffect(() => {
    const unsubscribe = api.onModelInventoryChanged?.(() => {
      api.getModelCatalog?.().then((catalog: { models: ModelEntry[] }) => setModels(catalog.models))
      api.getInstalledModels?.().then(setInstalled)
      refreshVision()
    })
    return typeof unsubscribe === 'function' ? unsubscribe : undefined
  }, [])

  const closeDetail = useCallback(() => {
    setDetail(null)
  }, [])

  useEffect(() => {
    if (
      !detail ||
      isKevModel(detail.id) ||
      detail.id.startsWith('local:') ||
      // Sizes are offered for chat models, and for any search result (image ones included).
      (!['text', 'vision', 'computer_use', 'video'].includes(detail.kind) &&
        models.some((catalogModel) => catalogModel.id === detail.id))
    ) {
      setDetailFilesLoading(false)
      return
    }
    let cancelled = false
    setDetailFiles([])
    setDetailFilesError(null)
    setDetailFilesLoading(true)
    // Beside the sizes, never in their way: with no answer the page simply lists the sizes.
    if (detail.kind === 'text' || detail.kind === 'vision')
      void Promise.resolve(api.getEngineVersions?.(detail.sourceModelId ?? detail.id))
        .then((versions?: EngineVersion[]) => !cancelled && setEngineVersions(versions ?? []))
        .catch(() => {})
    // A version for another engine has no GGUF sizes of its own.
    void Promise.resolve(engineModelSource(detail.id) ? [] : api.getModelFiles?.(detail.id))
      .then((files: DownloadableModelFile[] | undefined) => {
        if (!cancelled)
          setDetailFiles(
            detail.kind === 'video' ? (files ?? []) : (files ?? []).filter(isModelWeightFile)
          )
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setDetailFilesError(
            error instanceof Error ? error.message : 'Could not load model files.'
          )
      })
      .finally(() => {
        if (!cancelled) setDetailFilesLoading(false)
      })
    return () => {
      cancelled = true
    }
    // Reads the catalog only to tell a search result from a catalog model; `detail` drives it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail])

  const importModel = async (): Promise<void> => {
    if (importing) return
    setImporting(true)
    try {
      const res = await api.importLocalModel?.()
      if (res?.success) {
        const c = await api.getModelCatalog?.()
        if (c) {
          setKinds(c.kinds)
          setModels(c.models)
        }
        setInstalled(await api.getInstalledModels?.())
        selectKind('text')
      } else if (res && !res.canceled && res.error) {
        await noticeDialog(modelImportFailedNotice(res.error))
      }
    } finally {
      setImporting(false)
    }
  }

  useEffect(() => {
    api
      .systemHealth?.()
      .then((h: { ramGb?: number; processorOnly?: boolean }) => {
        setRamGb(h.ramGb ?? null)
        setProcessorOnly(h.processorOnly === true)
      })
      .catch(() => {})
    const catalog = api.getModelCatalog?.()
    if (!catalog) setCatalogLoaded(true)
    catalog
      ?.then((c: { kinds: string[]; models: ModelEntry[] }) => {
        setKinds(c.kinds)
        setModels(c.models)
        setActiveKind((current) =>
          current === 'storage' || c.kinds.includes(current) ? current : (c.kinds[0] ?? 'text')
        )
      })
      .finally(() => setCatalogLoaded(true))
    api.getInstalledModels?.().then(setInstalled)
    refreshVision()
    refreshActive()
  }, [])

  useModelDownloadProgress((d: ModelDownloadProgressEvent) => {
    if (d.status === 'cancelled') {
      setProgress((p) => withoutProgressEntry(p, d.modelId))
      return
    }
    const { modelId, ...fields } = d
    setProgress((p) => {
      const prev = p[modelId]
      return {
        ...p,
        [modelId]: {
          ...prev,
          ...fields,
          percent: fields.percent ?? prev?.percent ?? 0,
          currentFile: fields.currentFile ?? prev?.currentFile
        }
      }
    })
    if (d.status === 'completed') {
      api.getModelCatalog?.().then((c: { kinds: string[]; models: ModelEntry[] }) => {
        setKinds(c.kinds)
        setModels(c.models)
      })
      api.getInstalledModels?.().then(setInstalled)
      refreshVision()
      refreshActive()
      const tab = switchWhenReady.current.get(d.modelId)
      if (tab !== undefined) {
        switchWhenReady.current.delete(d.modelId)
        // The exact package installed, so a size picked in the panel is the size that loads.
        void switchToReady(d.installedId ?? d.modelId, tab, d.modelName)
      }
    }
    if (d.status === 'failed') switchWhenReady.current.delete(d.modelId)
    if (d.status === 'completed' && activeKind === 'embedding') loadEmbeddingInstalled()
  })
  // A search model downloads through the shared queue; choosing it stays a separate step.
  const downloadEmbedding = (id: string): void => {
    setProgress((p) => ({ ...p, [id]: { percent: 0, status: 'queued' } }))
    void Promise.resolve(api.downloadModel?.(id)).then(
      (r?: { success: boolean; error?: string }) => {
        if (!r || r.success || r.error === 'cancelled') return
        setProgress((p) => ({
          ...p,
          [id]: { ...p[id], percent: 0, status: 'failed', error: r.error }
        }))
      }
    )
  }

  const cancelDownload = (id: string): void => {
    switchWhenReady.current.delete(id)
    void api.cancelModelDownload?.(id)
    setProgress((p) => withoutProgressEntry(p, id))
  }
  const download = (id: string, fileName?: string): void => {
    // A new model becomes the one in use when it lands; adding a missing part to an installed one
    // leaves the current choice alone.
    if (!installed.includes(id)) switchWhenReady.current.set(id, activeKind)
    // 'queued', not 'downloading': nothing has been downloaded yet, and claiming otherwise is what
    // left a refused request showing a spinner at 0% forever. The main process moves it to
    // 'downloading' when bytes actually start, and to 'failed' if it never gets that far.
    setProgress((p) => ({ ...p, [id]: { percent: 0, status: 'queued' } }))
    void Promise.resolve(api.downloadModel?.(id, fileName)).then(
      (r?: { success: boolean; error?: string }) => {
        if (!r || r.success) return
        // You cancelled it, so there is nothing to report: the download resolves unsuccessfully by
        // design, and the progress channel has already cleared the card. Treating that as a failure
        // put a red "cancelled" box under a model you had just chosen to stop.
        if (r.error === 'cancelled') return
        // A refusal also arrives on the progress channel; recording it here too means the card
        // still tells the truth if this window was not listening when the event went out.
        setProgress((p) => ({
          ...p,
          [id]: { ...p[id], percent: 0, status: 'failed', error: r.error }
        }))
      }
    )
  }
  const retryDownload = (id: string): void => {
    setProgress((p) => withoutProgressEntry(p, id))
    download(id, chosenVariants[id])
  }
  const removeModel = async (id: string, label: string): Promise<void> => {
    const external = id.startsWith('external:')
    const dialog = external ? trashExternalModelDialog(label) : deleteModelDialog(label)
    if (!(await confirmDialog(dialog))) return
    setDeleting(id)
    try {
      const result = (await api.deleteModel?.(id)) as
        { success?: boolean; error?: string } | undefined
      if (result && result.success === false && result.error)
        await noticeDialog(modelRemoveFailedNotice(label, result.error))
      setInstalled(await api.getInstalledModels?.())
      refreshActive()
      if (activeKind === 'embedding') loadEmbeddingInstalled()
    } finally {
      setDeleting(null)
    }
  }
  const downloadSize = (id: string, fileName: string): void => {
    setChosenVariants((chosen) => ({ ...chosen, [id]: fileName }))
    download(id, fileName)
  }
  const activateModel = async (id: string): Promise<void> => {
    if (switching) return
    try {
      const fit = await api.estimateModelFit?.(id)
      if (fit && fit.level !== 'ok') {
        if (!(await confirmDialog(loadModelAnywayDialog(fit.message)))) return
      }
    } catch {
      /* best-effort */
    }
    setSwitchError(null)
    setSwitching(id)
    try {
      // Single activation seam — main process routes by kind (chat LLM vs modal default).
      const res =
        activeKind === 'computer_use'
          ? await api.activateModel?.(id, activeKind, 'models_screen')
          : await api.activateModel?.(id, undefined, 'models_screen')
      if (res?.success) refreshActive()
      else setSwitchError(res?.error ? `Couldn't switch: ${res.error}` : "Couldn't switch model")
    } catch (e) {
      setSwitchError(e instanceof Error ? e.message : "Couldn't switch model")
    } finally {
      setSwitching(null)
    }
  }
  // A finished download takes over its slot, then offers the next step.
  // It goes through the same checks as Use: a model that does not run well waits for the person
  // to choose it, a Tasks model takes the Tasks slot, and a failure is said.
  const switchToReady = async (id: string, tab: string, name?: string): Promise<void> => {
    const label = name ?? models.find((m) => m.id === id)?.name ?? id
    const chat = tab === 'text'
    const fit = await api.estimateModelFit?.(id).catch(() => null)
    if (fit && fit.level !== 'ok') return
    let res: { success?: boolean; error?: string } | undefined
    try {
      res =
        tab === 'computer_use'
          ? await api.activateModel?.(id, tab, 'models_screen')
          : await api.activateModel?.(id, undefined, 'models_screen')
    } catch (e) {
      setSwitchError(e instanceof Error ? e.message : "Couldn't switch model")
      return
    }
    if (!res?.success) {
      setSwitchError(res?.error ? `Couldn't switch: ${res.error}` : "Couldn't switch model")
      return
    }
    refreshActive()
    setReady({ id, name: label, chat })
  }
  const openChat = (): void => {
    setReady(null)
    window.dispatchEvent(new CustomEvent('og:navigate', { detail: 'memory-chat' }))
  }
  const openModelSettings = (kind?: string): void => {
    openModelSettingsPanel(modelSettingsTabForKind(kind))
  }

  const searchEnabled = activeKind !== 'voice' && activeKind !== 'transcription'
  // The typed query paints immediately; everything derived from it - the remote search, the
  // filtered grid - follows on the deferred value, so a keystroke never waits on the list.
  const deferredQuery = useDeferredValue(query)
  // Every GGUF model runs on llama.cpp: only the other engines need looking up. Chat models only.
  const lookupEngine =
    activeKind === 'text' && (engineFilter === 'litert' || engineFilter === 'mlx')
      ? engineFilter
      : null
  const hasEngine = useCallback(
    (id: string): boolean => !lookupEngine || !!engineFamilies?.has(modelFamilyKey(id)),
    [lookupEngine, engineFamilies]
  )
  const searchingMode = searchEnabled && deferredQuery.trim().length >= 2
  const totalBytes = (m: { files?: { sizeBytes?: number }[] }): number =>
    (m.files || []).reduce((s, f) => s + (f.sizeBytes || 0), 0)

  useEffect(() => {
    void Promise.resolve(api.getEngines?.())
      .then((engines?: ChatEngine[]) => setOtherEngines(engines ?? []))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!lookupEngine || deferredQuery.trim().length >= 2) return
    // Browsing: the search below asks for itself.
    let live = true
    setEngineFamilies(null)
    setSearching(true)
    void Promise.resolve(api.getModelsWithEngine?.('', lookupEngine))
      .then((families?: string[]) => live && setEngineFamilies(new Set(families ?? [])))
      .catch(() => live && setEngineFamilies(new Set()))
      .finally(() => live && setSearching(false))
    return () => {
      live = false
    }
  }, [deferredQuery, lookupEngine])

  useEffect(() => {
    const q = deferredQuery.trim()
    if (!searchEnabled || q.length < 2) {
      setHfResults([])
      // A cleared query asks for no search, so a superseded or cancelled one must not keep spinning.
      setSearching(false)
      return
    }
    setSearching(true)
    // The families found for another engine say nothing about this one.
    if (lookupEngine) setEngineFamilies(null)
    // A slow answer for an earlier query must never replace the results the user is looking at:
    // the request is abandoned the moment a newer query supersedes it.
    let live = true
    const t = setTimeout(async () => {
      try {
        const families: string[] | undefined = lookupEngine
          ? await api.getModelsWithEngine?.(q, lookupEngine)
          : undefined
        const res = await (families
          ? api.searchModels?.(q, activeKind, families)
          : api.searchModels?.(q, activeKind))
        if (!live) return
        if (families) setEngineFamilies(new Set(families))
        setHfResults(res ?? [])
      } catch {
        if (live) setHfResults([])
      } finally {
        if (live) setSearching(false)
      }
    }, 400)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [deferredQuery, activeKind, searchEnabled, lookupEngine])

  const list = useMemo(
    () => models.filter((model) => modelShowsOnTab(model, activeKind)),
    [models, activeKind]
  )

  // The image model recommended for this machine's RAM (Light Q4 on <=16GB, full
  // Q8 above) — one pure rule, reused for both the badge and the top-of-list sort.
  const recommendedImageId = useMemo(() => recommendedImageModelId(models, ramGb), [models, ramGb])
  // One fit rule for every card (shared with the detail panel and the switch warning). A search result
  // has no file list yet, so its size is estimated from its parameter count at the usual 4-bit size.
  const estimatedBytes = (m: { files?: ModelFile[]; params?: number }): number =>
    totalBytes(m) || (m.params ? m.params * 0.6e9 : 0)
  const displayed = useMemo(
    () =>
      filterAndSort(
        [
          ...list
            .filter((model) => {
              const name = `${model.name} ${model.id}`.toLowerCase()
              return deferredQuery
                .trim()
                .toLowerCase()
                .split(/\s+/)
                .every((term) => name.includes(term))
            })
            .map((model) => ({
              id: model.id,
              name: model.name,
              org: model.org ?? '',
              downloads: undefined,
              likes: undefined,
              lastModified: undefined,
              credibility: undefined,
              params: model.params,
              activeParams: model.activeParams,
              variants: undefined,
              hasMtp: undefined,
              newer: model.supersededBy,
              madeFrom: undefined
            })),
          ...hfResults.filter(
            (result) =>
              !list.some(
                (model) =>
                  model.id === result.id ||
                  baseModelKey(model.id) === baseModelKey(result.id) ||
                  result.variants?.includes(model.id)
              )
          )
        ].map((r) => ({
          id: r.id,
          name: r.name,
          org: r.org,
          downloads: r.downloads,
          likes: r.likes,
          lastModified: r.lastModified,
          credibility: r.credibility as Credibility | undefined,
          params: r.params ?? parseParamCount(r.name) ?? parseParamCount(r.id),
          activeParams: r.activeParams,
          variants: r.variants,
          hasMtp: r.hasMtp,
          newer: r.newer,
          madeFrom: r.madeFrom
        })),
        filterState
      ).filter((r) => {
        if (!hasEngine(r.id)) return false
        // The size filter holds in search too: a catalog model by its files, a search result by
        // its parameter count (as its card estimates it). A result of unknown size cannot promise
        // to fit, so a chosen size hides it.
        if (sizeBucket == null) return true
        const bytes = estimatedBytes(
          list.find((m) => m.id === r.id) ?? { params: r.params ?? undefined }
        )
        return bytes > 0 && bytes <= sizeBucket * 1e9
      }),
    [hfResults, filterState, list, deferredQuery, sizeBucket, hasEngine]
  )

  // Tags offered as filter chips — every tag present in this tab's models.
  const availableTags = useMemo(() => collectTags(list).filter((t) => !NOISE_TAG.test(t)), [list])

  const ramTier = useCallback(
    (m: { files?: ModelFile[]; params?: number; minRamGb?: number }): FitTier => {
      const gb = estimatedBytes(m) / 1e9
      return ramGb && gb ? catalogFitTier(gb, ramGb, m.minRamGb) : 'easy'
    },
    [ramGb]
  )
  /** Until someone asks for an order, chat models open on the smartest that runs well here. */
  const inOpeningOrder = useCallback(
    <T extends ModelEntry>(models: T[]): T[] =>
      activeKind === 'text' && filterState.sort === 'recommended'
        ? smartestThatFits(models, ramTier)
        : models,
    [activeKind, filterState.sort, ramTier]
  )

  const displayedCatalog = useMemo(
    () =>
      inOpeningOrder(
        filterAndSort(
          list.map((m) => ({
            ...m,
            org: m.org ?? '',
            params: m.params ?? parseParamCount(m.name) ?? undefined,
            credibility: determineCredibility((m.id || '').split('/')[0]!)
          })),
          filterState
        )
      )
        .filter((m) => hasEngine(m.id))
        .filter((m) => sizeBucket == null || totalBytes(m) <= sizeBucket * 1e9)
        .filter(
          (m) =>
            activeKind !== 'text' || (USE_CASES.find((u) => u.id === useCase)?.match(m) ?? true)
        )
        .filter((m) => matchesAllTags(m.tags, selectedTags))
        .sort((a, b) => {
          // Active first, then other installed, then available — within each tier keep feature rank.
          const rank = (x: { id: string }): number =>
            activeIds.has(x.id) ? 0 : installed.includes(x.id) ? 1 : 2
          return (
            rank(a) - rank(b) ||
            // Chat models are already smartest first; another order someone asked for is kept too.
            (filterState.sort === 'recommended' && activeKind !== 'text'
              ? featureRank(a, recommendedImageId) - featureRank(b, recommendedImageId)
              : 0)
          )
        }),
    [
      list,
      inOpeningOrder,
      filterState,
      sizeBucket,
      hasEngine,
      activeKind,
      useCase,
      selectedTags,
      activeIds,
      installed,
      recommendedImageId
    ]
  )

  // One card per model: its quantizations (Full quality, Light) are picked in the side panel. The card
  // stands for the option sorted first (active, installed, recommended), or the one downloading when
  // none is installed yet.
  const displayedModels = useMemo(
    () =>
      collapseQuantizations(displayedCatalog, list, (option) => {
        const p = progress[option.id]
        const isDownloading = !!p && p.status !== 'completed' && p.status !== 'failed'
        const familyInstalled = list.some(
          (entry) =>
            (entry.quantOf ?? entry.id) === (option.quantOf ?? option.id) &&
            installed.includes(entry.id)
        )
        return isDownloading && !familyInstalled
      }),
    [displayedCatalog, list, progress, installed]
  )

  const tabs = internalTabRoutes('models').filter(
    ({ id }) => id === 'storage' || kinds.includes(id)
  )

  // Live download summary for the Storage tab label. The manager owns queued vs
  // transferring; this surface only counts its emitted statuses.
  const storageCounts = {
    downloading: Object.values(progress).filter((p) => p.status === 'downloading').length,
    queued: Object.values(progress).filter((p) => p.status === 'queued').length,
    failed: Object.values(progress).filter((p) => p.status === 'failed').length
  }

  // Fast, Balanced and Best for this device on every model tab (chat, image, voice, transcription),
  // from the models that fit with room (shared rule). Task models play roles, not tiers: no picks.
  const chosenPicks = useMemo(() => {
    if (activeKind === 'computer_use' || activeKind === 'storage') return null
    if (activeKind === 'image') return desktopImagePicks(ramGb)
    // The public test of each kind of model sets the order (shared rules).
    const pick = activeKind === 'text' ? pickModelsForDevice : pickMediaForDevice
    return pick(
      list
        .filter(
          (m) =>
            (activeKind !== 'text' || m.kind === 'text' || m.kind === 'vision') &&
            !m.quantOf &&
            !m.remoteServerId &&
            !m.appOnly &&
            m.availability !== 'coming_soon' &&
            // A pick works for everyone, so an English-only transcriber stays in the list.
            !(m.kind === 'transcription' && m.tags?.includes('English'))
        )
        .map((m) => ({
          id: m.id,
          sizeBytes: totalBytes(m),
          params: m.params,
          publicScore: m.publicScore,
          quality: m.quality,
          activeParams: m.activeParams,
          supersededBy: m.supersededBy,
          nonCommercial: m.nonCommercial,
          org: m.org,
          sourceModelId: m.sourceModelId,
          minRamGb: m.minRamGb,
          kind: m.kind
        }))
        .filter((m) => activeKind !== 'text' || !processorOnly || quickOnProcessor(m)),
      ramGb
    )
  }, [list, ramGb, processorOnly, activeKind])
  const bestModel = list.find((m) => m.id === chosenPicks?.best)
  const picks = useMemo(() => {
    if (!chosenPicks) return []
    const slots: [string, string | null][] = [
      // The highest public score first.
      ['Quality', chosenPicks.best],
      ['Balanced', chosenPicks.balanced],
      ['Fast', chosenPicks.fast]
    ]
    return slots.flatMap(([label, id]) => {
      const model = list.find((m) => m.id === id)
      // A model already on this device lives under "On this device"; the picks are for getting one.
      const owned = list.some((m) => (m.quantOf ?? m.id) === id && installed.includes(m.id))
      return model && !owned ? [{ label, model }] : []
    })
  }, [list, chosenPicks, installed])
  // A pick stands for its whole family (every quantization of it is one card).
  const pickIds = new Set(picks.map((pick) => pick.model.id))
  const isPick = (m: ModelEntry): boolean => pickIds.has(m.quantOf ?? m.id)

  const filtersNarrowing =
    hasActiveFilters(filterState) ||
    sizeBucket !== null ||
    (activeKind === 'text' && engineFilter !== 'all') ||
    selectedTags.length > 0 ||
    (activeKind === 'text' && useCase !== 'all')
  // The picks lead each tab while the person is browsing; a filter or an order of their own means they know
  // what they want.
  const showPicks = !filtersNarrowing && filterState.sort === 'recommended' && picks.length > 0

  // One set of facts per model, said the same on its card, in its panel and in each size option.
  const pickLabelFor = (m: ModelEntry): string | undefined =>
    picks.find((pick) => pick.model.id === (m.quantOf ?? m.id))?.label
  /** A video or image pack is its own weights plus the encoder and VAE several models share: said
   *  apart, the model's figure matches Hugging Face's and a second model's quick download makes
   *  sense. Any other model: its download, and what is left of it when part is on disk. */
  const sizeLine = (m: ModelEntry): string | null => {
    const total = totalBytes(m)
    if (!total) return null
    const isInstalled = installed.includes(m.id)
    const shared =
      m.kind === 'video' || m.kind === 'image' ? m.files.filter((file) => file.role === 'aux') : []
    if (shared.length) {
      const sharedBytes = shared.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
      const here = !isInstalled && shared.every((file) => m.onDiskFiles?.includes(file.name))
      return `${formatSize(total - sharedBytes)} model + ${formatSize(sharedBytes)} shared parts${here ? ' (already on this Mac)' : ''}`
    }
    return !isInstalled && m.missingBytes !== undefined
      ? `${formatSize(total)} · ${formatSize(m.missingBytes)} left to download`
      : formatSize(total)
  }
  /** Labels and modes as one list. None repeats the pick (Fast, Best) or a size option's name
   *  (Full quality, Light): the card and panel already say those. */
  const tagsFor = (m: ShownModel, pickLabel?: string): string[] => {
    const said = new Set(
      [pickLabel, ...(m.quantOptions ?? []).flatMap((option) => [option.quantLabel, option.quant])]
        .filter((word): word is string => Boolean(word))
        .map((word) => word.toLowerCase())
    )
    const all = [
      ...(m.tags ?? []),
      ...[...(m.imageModes ?? []), ...(m.videoModes ?? [])].map((mode) => MODE_LABELS[mode] ?? mode)
    ]
    return all.filter(
      (tag, index) =>
        !NOISE_TAG.test(tag) &&
        !said.has(tag.toLowerCase()) &&
        all.findIndex((other) => other.toLowerCase() === tag.toLowerCase()) === index
    )
  }
  /** What is happening to a model's download, with its bar: the same words on the card and panel. */
  const downloadState = (
    m: ModelEntry
  ): { status: React.JSX.Element | null; bar: React.JSX.Element | null } => {
    const comingSoon = m.availability === 'coming_soon'
    const isInstalled = installed.includes(m.id)
    const prog = progress[m.id]
    const downloading = prog && prog.status !== 'completed' && prog.status !== 'failed'
    const downloadProgress = prog ? projectProgress(prog) : null
    const timeRemaining = downloadProgress ? downloadTimeRemaining(downloadProgress) : null
    const status = comingSoon ? (
      <span className="text-xs text-neutral-500">Available after support is fully tested</span>
    ) : isActive(m.id) || isInstalled ? null : downloading ? (
      // The percent is NOT in the button: a control whose meaning is "Cancel" is the one place
      // the card's main number should not live.
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1 gap-y-0.5 text-xs text-neutral-500">
        <span className="text-neutral-300">
          {prog.status === 'queued' ? (
            'Queued'
          ) : downloadProgress?.determinate ? (
            <>
              <AnimatedNumber value={Math.round(downloadProgress.percentage ?? 0)} />%
            </>
          ) : (
            <TextShimmer as="span">Downloading</TextShimmer>
          )}
        </span>
        {downloadProgress && downloadProgress.totalBytes !== undefined ? (
          <span className="whitespace-nowrap">
            {formatSize(downloadProgress.currentBytes)} of {formatSize(downloadProgress.totalBytes)}
          </span>
        ) : prog.downloadedMB && prog.totalMB ? (
          <span className="whitespace-nowrap">
            {formatTransferred(prog.downloadedMB)} of {formatTransferred(prog.totalMB)}
          </span>
        ) : null}
        {prog.waiting ? (
          <span>· {prog.waiting}</span>
        ) : downloadProgress?.bytesPerSecond !== undefined ? (
          <span className="whitespace-nowrap">
            · {formatTransferSpeed(downloadProgress.bytesPerSecond)}
          </span>
        ) : null}
        {timeRemaining && !prog.waiting ? (
          <span className="whitespace-nowrap">· {timeRemaining}</span>
        ) : null}
        <span className="min-w-0 truncate">{downloadPartLabel(prog)}</span>
      </div>
    ) : prog?.status === 'failed' ? (
      // A failure is a STATE of the action row, not a banner under it: reason here, one retry
      // control in the trailing actions.
      <span className="min-w-0 text-xs text-red-400/90" title={prog.error} role="status">
        {downloadFailureText(prog.error)}{' '}
        {downloadFailureFix(prog.error) === 'privacy' && (
          <button
            onClick={() => void api.openFilesAndFoldersSettings?.()}
            className="underline underline-offset-2 hover:text-red-300"
          >
            Open Privacy Settings
          </button>
        )}
        {downloadFailureFix(prog.error) === 'folder' && (
          <button
            onClick={() => selectKind('storage')}
            className="underline underline-offset-2 hover:text-red-300"
          >
            Choose folder
          </button>
        )}
      </span>
    ) : null
    // One bar, one line: the bar carries the shape of the progress, the line the exact amount.
    const bar = downloading ? (
      <Progress
        aria-label={`${m.name} download progress`}
        value={downloadProgress?.percentage ?? 0}
      >
        <ProgressTrack className="h-0.5">
          <ProgressIndicator
            className={
              prog.status === 'queued'
                ? 'bg-primary/40 shadow-none duration-300 ease-out motion-reduce:transition-none'
                : 'duration-300 ease-out motion-reduce:transition-none'
            }
          />
        </ProgressTrack>
      </Progress>
    ) : null
    return { status, bar }
  }
  const tagChip = (t: string): React.JSX.Element => {
    // "Fast" = distilled few-step model: the emerald brand accent, the quick pick.
    // "Light" = a smaller, lower-memory build: a softer outline, distinct from "Fast".
    const isFast = /^fast/i.test(t)
    const isLight = /^light$/i.test(t)
    const cls = isFast
      ? 'border border-green-500/60 text-green-500'
      : isLight
        ? 'border border-emerald-300/50 text-emerald-300'
        : /challenger/i.test(t)
          ? 'text-amber-400'
          : 'bg-neutral-800 text-neutral-500'
    return (
      <span key={t} className={`rounded-sm px-1 py-px text-[11px] uppercase tracking-wide ${cls}`}>
        {t}
      </span>
    )
  }
  const pickChip = (label: string): React.JSX.Element => (
    <span className="shrink-0 rounded-sm bg-green-500 px-2 py-px text-[11px] font-semibold uppercase tracking-wide text-black">
      {label}
    </span>
  )

  const renderCard = (
    m: ShownModel & SearchExtras & { credibility?: string; params?: number; org?: string },
    isHf = false,
    pickLabel?: string
  ): React.JSX.Element => {
    // A model with several quantizations is one card, named for the model; the size is chosen in
    // the side panel.
    const choosesQuant = (m.quantOptions?.length ?? 0) > 1
    const displayName = choosesQuant ? m.quantOptions![0]!.name : m.name
    const isInstalled = installed.includes(m.id)
    const isRemote = Boolean(m.remoteServerId)
    const active = isActive(m.id)
    const prog = progress[m.id]
    const downloading = prog && prog.status !== 'completed' && prog.status !== 'failed'
    // Installed, vision-capable, but the projector isn't on disk (e.g. downloaded before
    // the model gained vision) → offer to fetch just the projector. downloadModel skips
    // files already present, so this pulls only the mmproj.
    const vs = visionSt[m.id]
    const projectorMissing = isInstalled && !!vs?.supportsVision && !vs.projectorInstalled
    const dflashMissing = isInstalled && !!vs?.supportsDflash && !vs.dflashInstalled
    const mtpMissing = isInstalled && !!vs?.supportsMtp && !vs.mtpInstalled
    const size = sizeLine(m) || (isHf && m.params ? `~${formatSize(estimatedBytes(m))}` : null)
    const helper = helperName(m)
    const meta = [helper, m.org, m.params ? formatParams(m.params) : null, size]
      .filter(Boolean)
      .join(' · ')
    const tier: FitTier = ramTier(m)
    // Size and fit already say "large" and "tight"; ranking labels say nothing to the person.
    // A pick's label already says Fast or Best; the same word as a tag beside it says it twice.
    const tags = tagsFor(m, pickLabel)
    // What makes this model quick or worth a second look, said once on the card.
    const fasterReplies =
      Boolean(m.hasMtp) ||
      Boolean(mtpHeadForModel(m.id)) ||
      m.files.some(
        (file) => file.role === 'aux' && /(?:^|[-_.])(mtp|dflash)(?:[-_.]|$)/i.test(file.name)
      )
    const newer = m.newer ?? m.supersededBy
    const otherUploads = m.variants?.length ?? 0
    const engine = chatEngineOfModel(m)
    const facts: Array<{ label: string; title: string; tone: 'good' | 'muted' | 'warn' }> = [
      ...(isInstalled && vs?.unsupported
        ? [{ label: "Can't run here", title: MODEL_UNSUPPORTED_REASON, tone: 'warn' as const }]
        : []),
      ...(m.activeParams
        ? [
            {
              label: 'Fast for its size',
              title: `Mixture of experts: needs the memory of ${m.params ? formatParams(m.params) : 'the whole model'}, runs at the speed of ${formatParams(m.activeParams)}`,
              tone: 'good' as const
            }
          ]
        : []),
      ...(fasterReplies
        ? [
            {
              label: 'Faster replies',
              title:
                'Comes with a draft head (MTP or DFlash) that guesses the next words, so replies arrive faster when the model fits in GPU memory',
              tone: 'good' as const
            }
          ]
        : []),
      ...(newer
        ? [
            {
              label: `Newer: ${newer}`,
              title: `${newer} does this job better`,
              tone: 'warn' as const
            }
          ]
        : []),
      ...(m.nonCommercial
        ? [
            {
              label: 'Research licence',
              title: 'Its licence does not allow commercial use',
              tone: 'warn' as const
            }
          ]
        : []),
      ...(otherUploads > 0
        ? [
            {
              label: `+${otherUploads} upload${otherUploads === 1 ? '' : 's'}`,
              title: `Also uploaded as: ${m.variants!.join(', ')}`,
              tone: 'muted' as const
            }
          ]
        : [])
    ]
    const comingSoon = m.availability === 'coming_soon'
    // The image pick for this machine's RAM, when the picks row is not already saying so.
    const recommended = !isHf && !showPicks && !!recommendedImageId && m.id === recommendedImageId
    const partsMissing = [
      ...(projectorMissing ? ['vision'] : []),
      ...(dflashMissing || mtpMissing ? ['faster replies'] : [])
    ]

    // One model, two layouts: the collections chapter's grid card and its table row share every
    // piece below, so a state (downloading, failed, active) reads the same in either view.
    const nameRow = (
      <div className="flex flex-wrap items-center gap-1">
        {isOffGridModel(m.id) && (
          <img
            src={offGridLogo}
            alt="Made by Off Grid AI"
            title="Made by Off Grid AI"
            className="size-3 shrink-0 rounded-[3px]"
          />
        )}
        <button
          onClick={() => openDetail(m)}
          className="truncate text-left text-xs text-neutral-100 transition-colors duration-100 hover:text-emerald-500"
        >
          {displayName}
        </button>
        {isInstalled && engine && <EngineTag engine={engine} />}
        {pickLabel && pickChip(pickLabel)}
        {/* What the model can do, as icons with tooltips: the shared capability rule. */}
        <span className="flex shrink-0 items-center gap-1">
          <ModelCapabilityIcons model={m} />
        </span>
      </div>
    )
    // A chat model we can speak for says how much it helps and what it is good at; any other keeps its own words.
    const story =
      isChatKind(m.kind) && !m.remoteServerId
        ? modelStory(m.sourceModelId ?? m.id, m.madeFrom)
        : undefined
    const cardLine = (story && storyLine(story, m.kind === 'vision')) ?? m.description
    const metaLine = (
      <>
        {/* Wraps rather than cuts: the size line says what the download costs in full. */}
        {meta && <div className="mt-0.5 text-xs leading-snug text-neutral-600">{meta}</div>}
        {cardLine && (
          <p className="mt-1 line-clamp-2 text-xs leading-snug text-neutral-400">{cardLine}</p>
        )}
      </>
    )
    // The same control as Download beside it: one size, one baseline, one hit area.
    const detailsButton = (
      <IconTip label="Details">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Details"
          onClick={() => openDetail(m)}
          className="shrink-0 text-neutral-500 opacity-0 transition-opacity duration-150 hover:text-neutral-300 focus-visible:opacity-100 group-hover:opacity-100"
        >
          <IconInfoCircle className="h-3.5 w-3.5" />
        </Button>
      </IconTip>
    )
    const badgeRow = (
      <>
        {(comingSoon ||
          recommended ||
          tags.length > 0 ||
          facts.length > 0 ||
          tier === 'tight' ||
          tier === 'wontFit') && (
          <div className="flex flex-wrap items-center gap-1">
            {comingSoon && (
              <span className="shrink-0 rounded-sm border border-amber-400/60 px-1 py-px text-[11px] uppercase tracking-wide text-amber-400">
                Coming soon
              </span>
            )}
            {recommended && (
              // Prominent FILLED emerald badge — the pick for this machine's RAM,
              // set apart from the outlined capability tags below.
              <span className="flex shrink-0 items-center gap-0.5 rounded-sm bg-green-500 px-2 py-px text-[11px] font-semibold uppercase tracking-wide text-black">
                <IconStarFilled className="h-2 w-2" /> Recommended for you
              </span>
            )}
            {tags.map(tagChip)}
            {facts.map((fact) => (
              <span
                key={fact.label}
                title={fact.title}
                className={`rounded-sm px-1 py-px text-[11px] uppercase tracking-wide ${
                  fact.tone === 'good'
                    ? 'border border-green-500/40 text-green-500'
                    : fact.tone === 'warn'
                      ? 'border border-amber-400/50 text-amber-400'
                      : 'text-neutral-500'
                }`}
              >
                {fact.label}
              </span>
            ))}
            {(tier === 'tight' || tier === 'wontFit') && (
              <span
                className={`rounded-sm px-2 py-px text-[11px] uppercase tracking-wide ${
                  tier === 'tight'
                    ? 'border border-amber-400/60 text-amber-400'
                    : 'border border-red-400/60 bg-red-400/10 text-red-400'
                }`}
                title={
                  tier === 'tight'
                    ? `Runs, with less room for long chats on this ${deviceNoun()}`
                    : `Larger than this ${deviceNoun()} can run well. You can still load it.`
                }
              >
                {fitLabel(tier)}
              </span>
            )}
          </div>
        )}
      </>
    )
    const availabilityNote = (
      <>
        {comingSoon && m.availabilityNote && (
          <p className="text-xs leading-relaxed text-neutral-600">{m.availabilityNote}</p>
        )}
        {/* Said on the card, not only on hover: the person sees why it can't be picked. */}
        {isInstalled && vs?.unsupported && (
          <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-400">
            {MODEL_UNSUPPORTED_REASON}
          </p>
        )}
      </>
    )
    // The status half of the action row: what is happening to this model right now (coming soon,
    // downloading, failed). Null when there is nothing to say, so a card stays one line shorter.
    const { status: statusNode, bar: progressBar } = downloadState(m)
    // The action half: trailing icon controls (the old label is each one's name and tooltip).
    const actionIcons = (
      <div className="flex shrink-0 items-center gap-1">
        {comingSoon ? null : active ? (
          <span className="flex items-center gap-1 text-xs text-green-500">
            <IconCircleCheck className="h-3.5 w-3.5 shrink-0" />{' '}
            {/* A task model says the role it plays, and where: several are active at once. */}
            {(m.kind === 'computer_use' && taskRoles?.badges[m.id]) || 'Active'}
          </span>
        ) : isInstalled && vs?.unsupported ? null : isInstalled ? (
          // Every installed model is activatable for its type — no kind branch.
          // Includes a downloaded HF model (registered as installed), so its search
          // card flips from Download to Use instead of resetting.
          <button
            onClick={() => activateModel(m.id)}
            disabled={!!switching}
            aria-busy={switching === m.id || undefined}
            className="flex items-center gap-1 rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-300 transition-all duration-150 hover:border-green-500 hover:text-emerald-500 active:scale-95 disabled:opacity-40"
          >
            {switching === m.id ? (
              <>
                <IconLoader2 className="h-3 w-3 animate-spin" />{' '}
                <TextShimmer as="span">Switching</TextShimmer>
              </>
            ) : (
              'Use'
            )}
          </button>
        ) : downloading ? (
          <IconTip label="Cancel">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Cancel"
              onClick={() => cancelDownload(m.id)}
              className="text-neutral-400 hover:text-red-400"
            >
              <GlyphSwap glyphKey={prog.status === 'queued' ? 'queued' : 'running'}>
                {prog.status === 'queued' ? (
                  <IconClock className="h-3.5 w-3.5" />
                ) : (
                  <IconX className="h-3.5 w-3.5" />
                )}
              </GlyphSwap>
            </Button>
          </IconTip>
        ) : prog?.status === 'failed' ? (
          <IconTip label="Try again">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Try again"
              onClick={() => retryDownload(m.id)}
              className="text-neutral-300 hover:text-emerald-500"
            >
              <IconRefresh className="h-3.5 w-3.5" />
            </Button>
          </IconTip>
        ) : (
          <IconTip label="Download">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Download"
              // A model with several sizes, a search result, or a list of another engine's models opens the
              // panel to pick the size.
              onClick={() =>
                choosesQuant || isHf || lookupEngine ? openDetail(m) : download(m.id)
              }
              className="text-neutral-300 hover:text-emerald-500"
            >
              <IconDownload className="h-3.5 w-3.5" />
            </Button>
          </IconTip>
        )}
        {isInstalled && active && !isRemote && supportsModelSettings(m.kind) && (
          <IconTip label="Open settings for the active model">
            <Button
              size="icon-xs"
              variant="ghost"
              onClick={() => openModelSettings(m.kind)}
              aria-label="Open model settings"
              className="text-neutral-500 hover:text-emerald-500"
            >
              <IconSettings className="h-3.5 w-3.5" />
            </Button>
          </IconTip>
        )}
        {isInstalled && !isRemote && (
          <button
            onClick={() => removeModel(m.id, m.name)}
            disabled={deleting === m.id || active}
            aria-label="Delete"
            title={
              active
                ? 'Switch to another model before deleting'
                : m.id.startsWith('external:')
                  ? 'Move to the Trash'
                  : 'Delete from disk'
            }
            className="rounded p-1 text-neutral-700 transition-all duration-150 hover:text-red-400 active:scale-90 disabled:opacity-30 group-hover:text-neutral-500"
          >
            {deleting === m.id ? (
              <IconLoader2 className="h-3 w-3 animate-spin" />
            ) : (
              <IconTrash className="h-3 w-3" />
            )}
          </button>
        )}
        {/* A table row keeps the delete slot when there is no delete, so "Use" lines up down
            the column instead of shifting by one icon on rows that cannot be deleted. */}
        {view === 'list' && !(isInstalled && !isRemote) ? (
          <span aria-hidden="true" className="w-5" />
        ) : null}
      </div>
    )
    // An installed model missing a part (vision, faster replies) gets one button that adds it.
    // downloadModel skips files already on disk, so only the missing part downloads.
    const repairActions = (
      <>
        {!comingSoon && partsMissing.length > 0 && !downloading && (
          <IconTip label={`Add ${partsMissing.join(' and ')}`}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Add ${partsMissing.join(' and ')}`}
              onClick={() => download(m.id)}
              className="self-start text-amber-300 hover:text-amber-200"
            >
              <IconDownload className="h-3.5 w-3.5" />
            </Button>
          </IconTip>
        )}
      </>
    )
    if (view === 'list') {
      return (
        <MotionRow
          key={m.id}
          layout
          initial={{ opacity: 0, x: -8 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 8 }}
          transition={COLLECTION_SPRING}
          data-state={active ? 'selected' : undefined}
          className="group align-middle transition-colors"
        >
          <TableCell className="whitespace-normal py-2">
            {nameRow}
            {metaLine}
          </TableCell>
          {/* Labels, then whatever the model is doing (downloading, failed, needs a part): one
              column, since a separate Status column stood empty on almost every row. */}
          <TableCell className="whitespace-normal py-2">
            {badgeRow}
            {availabilityNote}
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
              {statusNode}
              {repairActions}
            </div>
            {downloading ? <div className="mt-1">{progressBar}</div> : null}
          </TableCell>
          <TableCell className="py-2">
            <div className="flex items-center justify-end gap-1">
              {actionIcons}
              {detailsButton}
            </div>
          </TableCell>
        </MotionRow>
      )
    }

    return (
      <motion.div
        key={m.id}
        role="listitem"
        layout
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.96 }}
        transition={COLLECTION_SPRING}
        whileHover={hoverMotion ? { y: -2 } : undefined}
        className="group relative"
      >
        <Card
          className={`h-full gap-1 p-3 transition-shadow duration-300 ${active ? ACTIVE_RING : ''}`}
        >
          {/* Title row: name and meta on the left, the actions trailing on the same line. */}
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              {nameRow}
              {metaLine}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {actionIcons}
              {detailsButton}
            </div>
          </div>
          {badgeRow}
          {availabilityNote}
          {statusNode}
          {repairActions}
          {progressBar}
        </Card>
      </motion.div>
    )
  }

  const GRID = `${CARD_GRID} py-3`

  // A named group of models as cards (a list of listitems) or as table rows. Both lay out with the
  // same spring, so filtering or a model changing state reflows its neighbours instead of jumping.
  const renderCollection = (
    label: string,
    items: React.ReactNode,
    gridClassName: string,
    listClassName = ''
  ): React.JSX.Element =>
    view === 'list' ? (
      <div className={listClassName}>
        <Table aria-label={label} className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="w-[40%]">Model</TableHead>
              <TableHead>Labels</TableHead>
              <TableHead className="w-48">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <AnimatePresence mode="popLayout" initial={false}>
              {items}
            </AnimatePresence>
          </TableBody>
        </Table>
      </div>
    ) : (
      <div role="list" aria-label={label} className={`relative ${gridClassName}`}>
        <AnimatePresence mode="popLayout" initial={false}>
          {items}
        </AnimatePresence>
      </div>
    )

  const clearFilters = (): void => {
    setFilterState(initialFilterState)
    setSizeBucket(null)
    setEngineFilter('all')
    setSelectedTags([])
    setUseCase('all')
  }

  return (
    <PageShell
      fill
      className="font-mono"
      title="Models"
      description={`Download, switch, and manage the models that run on this ${deviceNoun()}.`}
      actions={
        <>
          <IconTip label={checkingCatalog ? 'Checking…' : 'Check for new models'}>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={checkingCatalog ? 'Checking…' : 'Check for new models'}
              aria-busy={checkingCatalog || undefined}
              onClick={() => void checkForNewModels()}
              disabled={checkingCatalog}
              className="text-neutral-400 hover:border-green-500/60 hover:text-emerald-500 disabled:opacity-50"
            >
              <IconRefresh className={`h-3.5 w-3.5${checkingCatalog ? ' animate-spin' : ''}`} />
            </Button>
          </IconTip>
          <IconTip label={importing ? 'Importing…' : 'Import .gguf'}>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={importing ? 'Importing…' : 'Import .gguf'}
              aria-busy={importing || undefined}
              onClick={importModel}
              disabled={importing}
              className="text-neutral-400 hover:border-green-500/60 hover:text-emerald-500 disabled:opacity-50"
            >
              <GlyphSwap glyphKey={importing ? 'busy' : 'idle'}>
                {importing ? (
                  <IconLoader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <IconUpload className="h-3.5 w-3.5" />
                )}
              </GlyphSwap>
            </Button>
          </IconTip>
        </>
      }
      toolbar={
        <Segmented
          label="Model types"
          size="sm"
          value={activeKind}
          onValueChange={selectKind}
          options={tabs.map(({ id: kind, label }) => ({
            id: kind,
            label: kind === 'storage' ? 'Storage' : label,
            icon:
              kind === 'storage' ? (
                <span className="flex items-center gap-1 text-[11px] uppercase tracking-wider">
                  <IconDatabase className="h-3 w-3" /> Storage
                  {/* Live counts: installed, transferring, queued, and failed. */}
                  <span className="ml-1 font-normal normal-case tracking-normal text-neutral-600">
                    {installed.length}
                  </span>
                  {storageCounts.downloading > 0 && (
                    <Badge size="sm" variant="success">
                      {storageCounts.downloading}↓
                    </Badge>
                  )}
                  {storageCounts.queued > 0 && (
                    <Badge size="sm" variant="secondary">
                      {storageCounts.queued} queued
                    </Badge>
                  )}
                  {storageCounts.failed > 0 && (
                    <Badge size="sm" variant="error">
                      {storageCounts.failed}✕
                    </Badge>
                  )}
                </span>
              ) : (
                <span className="text-[11px] uppercase tracking-wider">{label}</span>
              )
          }))}
        />
      }
    >
      {/* Storage tab */}
      {activeKind === 'storage' && (
        <div className={`${LIST_SCROLL} py-4`}>
          <StoragePanel />
        </div>
      )}

      {activeKind === 'embedding' && (
        <div className={`${LIST_SCROLL} py-4`}>
          <p className="mb-4 text-xs text-neutral-500">
            The embedding model powers semantic search and project knowledge. Changing it rebuilds
            saved indexes now. This can take time.
          </p>
          <div className="mb-4 flex max-w-md items-center gap-2 rounded-md border border-neutral-800 bg-neutral-900/60 px-3 py-2 focus-within:border-neutral-600">
            <IconSearch className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search Hugging Face embedding models"
              aria-label="Search embedding models"
              className="min-w-0 flex-1 bg-transparent text-xs text-neutral-200 placeholder-neutral-600 outline-none"
            />
            {searching && <IconLoader2 className="h-3.5 w-3.5 animate-spin text-neutral-500" />}
          </div>
          {switchError && (
            <div role="alert" className="mb-3 text-xs text-neutral-300">
              {switchError}
            </div>
          )}
          <div className="mb-2 text-[11px] uppercase tracking-widest text-neutral-500">
            Recommended models
          </div>
          <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
            {embeddingChoices?.models.map((model) => (
              <div
                key={model.id}
                className="rounded-md border border-neutral-800 bg-neutral-900/40 p-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 text-sm text-neutral-200">
                      {model.name}
                      {model.badge && (
                        <span className="rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-400">
                          {model.badge}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-xs text-neutral-500">{model.detail}</div>
                  </div>
                  {embeddingChoices.active === model.id ? (
                    <span className="text-xs text-green-500">Active</span>
                  ) : (
                    <div className="flex shrink-0 items-center gap-1">
                      {(() => {
                        const job = progress[model.id]
                        if (job && (job.status === 'queued' || job.status === 'downloading'))
                          return (
                            <>
                              <span className="text-xs tabular-nums text-neutral-500">
                                {job.status === 'queued' ? 'Queued' : `${Math.round(job.percent)}%`}
                              </span>
                              <IconTip label="Cancel">
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label="Cancel"
                                  onClick={() => cancelDownload(model.id)}
                                >
                                  <IconX className="h-3 w-3" />
                                </Button>
                              </IconTip>
                            </>
                          )
                        return embeddingInstalled.has(model.id) ? (
                          <IconTip label="Delete">
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`Delete ${model.name}`}
                              disabled={deleting === model.id}
                              onClick={() => void removeModel(model.id, model.name)}
                              className="text-neutral-500 hover:text-red-400"
                            >
                              <IconTrash className="h-3 w-3" />
                            </Button>
                          </IconTip>
                        ) : (
                          <IconTip label={job?.status === 'failed' ? 'Retry download' : 'Download'}>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`Download ${model.name}`}
                              onClick={() => downloadEmbedding(model.id)}
                              className="text-neutral-500 hover:text-white"
                            >
                              {job?.status === 'failed' ? (
                                <IconRefresh className="h-3 w-3" />
                              ) : (
                                <IconDownload className="h-3 w-3" />
                              )}
                            </Button>
                          </IconTip>
                        )
                      })()}
                      <button
                        type="button"
                        onClick={() => void chooseEmbedding(model.id)}
                        disabled={switching !== null}
                        className="shrink-0 rounded-md border border-neutral-700 px-3 py-1 text-xs text-neutral-300 transition-colors hover:border-green-500 hover:text-white focus-visible:outline focus-visible:outline-green-500"
                      >
                        {switching === model.id ? 'Changing...' : 'Use'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
          {query.trim().length >= 2 && (
            <div className="mt-5">
              <div className="mb-2 text-[11px] uppercase tracking-widest text-neutral-500">
                Hugging Face results
              </div>
              {!searching && hfResults.length === 0 && (
                <p className="text-xs text-neutral-500">
                  No compatible text embedding models found.
                </p>
              )}
              <div
                role="list"
                aria-label="Embedding model search results"
                className="grid grid-cols-1 gap-2 lg:grid-cols-2"
              >
                {hfResults.map((model) => (
                  <div
                    role="listitem"
                    key={model.id}
                    className="rounded-md border border-neutral-800 bg-neutral-900/40 p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm text-neutral-200" title={model.id}>
                          {model.name}
                        </div>
                        <div className="mt-1 truncate text-xs text-neutral-500" title={model.id}>
                          {model.id}
                        </div>
                      </div>
                      {embeddingChoices?.active === model.id ? (
                        <span className="text-xs text-green-500">Active</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void chooseEmbedding(model.id)}
                          disabled={switching !== null}
                          className="shrink-0 rounded-md border border-neutral-700 px-3 py-1 text-xs text-neutral-300 transition-colors hover:border-green-500 hover:text-white focus-visible:outline focus-visible:outline-green-500 disabled:opacity-50"
                        >
                          {switching === model.id ? 'Checking...' : 'Use'}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {activeKind === 'video' && !isPro && (
        <div className={`${LIST_SCROLL} py-4`}>
          <div className="max-w-xl rounded-md border border-neutral-800 bg-neutral-900/40 p-4">
            <VideoProUpsell />
          </div>
        </div>
      )}

      {/* Catalog tab */}
      {activeKind !== 'storage' &&
        activeKind !== 'embedding' &&
        (activeKind !== 'video' || isPro) && (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Filter bar */}
            <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-neutral-800/60 py-2">
              {searchEnabled && (
                <InputGroup data-focus-surface="models-search" className="w-auto rounded">
                  <InputGroupAddon>
                    <IconSearch className="h-3 w-3 shrink-0 text-neutral-600" aria-hidden="true" />
                  </InputGroupAddon>
                  <InputGroupInput
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search models…"
                    className="w-44 text-xs"
                  />
                  {searching && (
                    <InputGroupAddon align="inline-end">
                      <IconLoader2 className="h-3 w-3 animate-spin text-neutral-600" />
                    </InputGroupAddon>
                  )}
                </InputGroup>
              )}
              {activeKind === 'text' && otherEngines.length > 0 && (
                <Sel
                  value={engineFilter}
                  onChange={(v) => setEngineFilter(v as 'all' | ChatEngine)}
                  allLabel="All engines"
                  options={CHAT_ENGINES.filter(
                    (engine) => engine === 'llama' || otherEngines.includes(engine)
                  ).map((engine) => ({ key: engine, label: CHAT_ENGINE_NAMES[engine] }))}
                />
              )}
              <Sel
                value={filterState.source}
                onChange={(v) =>
                  setFilterState((s) => ({ ...s, source: v as FilterState['source'] }))
                }
                allLabel="All sources"
                options={CREDIBILITY_OPTIONS}
              />
              <Sel
                value={filterState.sort}
                onChange={(v) => setFilterState((s) => ({ ...s, sort: v as FilterState['sort'] }))}
                options={SORT_OPTIONS}
                prefix="Sort: "
              />
              <Segmented
                label="Fits in memory"
                size="sm"
                tone="quiet"
                value={sizeBucket === null ? 'any' : String(sizeBucket)}
                onValueChange={(id) => setSizeBucket(id === 'any' ? null : Number(id))}
                options={[
                  { id: 'any', label: 'Any' },
                  ...(SIZE_BUCKETS as readonly number[]).map((b) => ({
                    id: String(b),
                    label: `≤${b}GB`
                  }))
                ]}
              />
              {filtersNarrowing && (
                <IconTip label="Clear filters">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Clear filters"
                    onClick={clearFilters}
                    className="text-neutral-500 hover:text-emerald-500"
                  >
                    <IconX className="h-3 w-3" />
                  </Button>
                </IconTip>
              )}
              <span className="ml-auto text-xs text-muted-foreground">
                <AnimatedNumber
                  value={searchingMode ? displayed.length : displayedCatalog.length}
                />{' '}
                models
              </span>
              <Segmented
                label="Layout"
                size="sm"
                tone="quiet"
                value={view}
                onValueChange={setView}
                options={[
                  { id: 'grid', label: 'Grid view', icon: <IconLayoutGrid className="h-3 w-3" /> },
                  { id: 'list', label: 'List view', icon: <IconList className="h-3 w-3" /> }
                ]}
              />
            </div>

            {/* Use-case chips (text only, browse mode) */}
            {activeKind === 'text' && !searchingMode && (
              <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-neutral-800/40 py-2">
                <Segmented
                  label="Use case"
                  size="sm"
                  value={useCase}
                  onValueChange={setUseCase}
                  options={USE_CASES.map((u) => ({ id: u.id, label: u.label }))}
                />
                <AnimatePresence mode="wait" initial={false}>
                  {useCase !== 'all' && (
                    <motion.span
                      key={useCase}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -6 }}
                      transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
                      className="ml-2 text-xs text-neutral-600"
                    >
                      {USE_CASES.find((u) => u.id === useCase)?.blurb}
                    </motion.span>
                  )}
                </AnimatePresence>
              </div>
            )}

            {/* Capability-tag chips (all tabs, browse mode) — Light / Photoreal / Fast /
              Anime … A chip narrows the list to models carrying every selected tag. */}
            {!searchingMode && availableTags.length > 0 && (
              <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-neutral-800/40 py-2">
                {/* One hover light glides from chip to chip (the collections chapter's rows). */}
                <AnimatedBackground
                  enableHover={hoverMotion}
                  className="rounded-full bg-[rgb(var(--og-rgb-text)/0.06)]"
                  transition={{ type: 'spring', bounce: 0.1, duration: 0.35 }}
                >
                  {availableTags.map((t) => (
                    <button
                      key={t}
                      data-id={t}
                      aria-pressed={selectedTags.includes(t)}
                      onClick={() => setSelectedTags((cur) => toggleTag(cur, t))}
                      className={`rounded-full border px-2 py-0.5 text-[11px] uppercase tracking-wide transition-[color,border-color,transform] duration-150 active:scale-95 ${
                        selectedTags.includes(t)
                          ? 'border-primary/60 text-primary'
                          : 'border-border text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </AnimatedBackground>
                {selectedTags.length > 0 && (
                  <IconTip label="clear">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label="clear"
                      onClick={() => setSelectedTags([])}
                      className="ml-1 text-neutral-600 hover:text-neutral-400"
                    >
                      <IconX className="h-3 w-3" />
                    </Button>
                  </IconTip>
                )}
              </div>
            )}

            <AnimatePresence initial={false}>
              {ready && (
                <motion.div
                  key="ready"
                  {...RISE}
                  role="status"
                  className="flex shrink-0 items-center gap-2 border-b border-green-500/20 bg-green-500/10 px-3 py-2 text-xs text-green-300"
                >
                  <IconCircleCheck className="h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{ready.name} is ready.</span>
                  {ready.chat && (
                    <Button size="xs" onClick={openChat}>
                      Chat now
                    </Button>
                  )}
                  <IconTip label="Dismiss">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label="Dismiss"
                      onClick={() => setReady(null)}
                      className="text-green-300/70 hover:text-green-200"
                    >
                      <IconX className="h-3 w-3" />
                    </Button>
                  </IconTip>
                </motion.div>
              )}
            </AnimatePresence>
            {switchError && (
              <div className="shrink-0 border-b border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                {switchError}
              </div>
            )}

            {/* Model grid */}
            <div className={LIST_SCROLL}>
              {searchingMode ? (
                <>
                  <AnimatePresence initial={false}>
                    {displayed.length === 0 && !searching && (
                      <motion.div key="no-results" {...RISE}>
                        <Empty className="py-10 md:py-10">
                          <EmptyHeader>
                            <EmptyMedia variant="icon">
                              <IconSearch />
                            </EmptyMedia>
                            <EmptyTitle className="text-base font-normal">No results</EmptyTitle>
                            <EmptyDescription className="text-xs">
                              No results for &quot;{query}&quot;.
                            </EmptyDescription>
                          </EmptyHeader>
                          <EmptyContent>
                            <Button size="sm" variant="outline" onClick={() => setQuery('')}>
                              Clear search
                            </Button>
                          </EmptyContent>
                        </Empty>
                      </motion.div>
                    )}
                  </AnimatePresence>
                  {renderCollection(
                    'Matching models',
                    displayed
                      .filter((r) => list.some((model) => model.id === r.id))
                      .map((r) => renderCard(list.find((model) => model.id === r.id)!)),
                    GRID,
                    'py-3'
                  )}
                  {displayed.some((r) => !list.some((model) => model.id === r.id)) && (
                    <Section label="More from Hugging Face" className="pt-4">
                      {renderCollection(
                        'More from Hugging Face',
                        displayed
                          .filter((r) => !list.some((model) => model.id === r.id))
                          .map((r) =>
                            renderCard(
                              {
                                id: r.id,
                                name: r.name,
                                kind: activeKind as ModelKind,
                                org: r.org,
                                files: [],
                                params: r.params ?? undefined,
                                credibility: r.credibility,
                                activeParams: r.activeParams,
                                variants: r.variants,
                                hasMtp: r.hasMtp,
                                newer: r.newer,
                                madeFrom: r.madeFrom
                              },
                              true
                            )
                          ),
                        CARD_GRID
                      )}
                    </Section>
                  )}
                </>
              ) : (
                (() => {
                  if (!catalogLoaded) {
                    // The catalog draws its own shape while it arrives, never a false "no match".
                    return (
                      <div
                        aria-busy="true"
                        aria-label="Loading models"
                        className={`${CARD_GRID} pt-6`}
                      >
                        {[0, 1, 2, 3, 4, 5].map((card) => (
                          <div key={card} className="space-y-3 rounded-2xl p-3">
                            <Skeleton className="h-3" style={{ width: `${62 - card * 5}%` }} />
                            <Skeleton className="h-2.5 w-2/5" />
                            <div className="flex items-center justify-between pt-3">
                              <Skeleton className="h-6 w-20 rounded-md" />
                              <Skeleton className="h-2.5 w-10" />
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                  }
                  if (displayedCatalog.length === 0) {
                    return (
                      <motion.div key="no-match" {...RISE}>
                        <Empty className="py-10 md:py-10">
                          <EmptyHeader>
                            <EmptyMedia variant="icon">
                              <IconSearch />
                            </EmptyMedia>
                            <EmptyTitle className="text-base font-normal">
                              No matching models
                            </EmptyTitle>
                            <EmptyDescription className="text-xs">
                              No models match the current filters.
                            </EmptyDescription>
                          </EmptyHeader>
                          {filtersNarrowing && (
                            <EmptyContent>
                              <Button size="sm" variant="outline" onClick={clearFilters}>
                                Clear filters
                              </Button>
                            </EmptyContent>
                          )}
                        </Empty>
                      </motion.div>
                    )
                  }
                  // One group of cards, the same rows on every tab: on this device, remote (a saved
                  // server's models), available to download, coming soon. `group` names the lists
                  // when a tab shows more than one group.
                  const cardRows = (all: ModelEntry[], group?: string): React.ReactNode => {
                    // A pick shows once, in the picks row.
                    const models = showPicks ? all.filter((m) => !isPick(m)) : all
                    const installedModels = models.filter(
                      (m) => installed.includes(m.id) && m.availability !== 'coming_soon'
                    )
                    const localModels = installedModels.filter((m) => !m.remoteServerId)
                    const remoteModels = installedModels.filter((m) => m.remoteServerId)
                    // A model a newer one replaces stays usable once installed, but is no longer offered.
                    const downloadable = models.filter(
                      (m) =>
                        !installed.includes(m.id) &&
                        m.availability !== 'coming_soon' &&
                        !m.supersededBy
                    )
                    const tooBig = downloadable.filter((m) => ramTier(m) === 'wontFit')
                    const availableModels = showTooBig
                      ? downloadable
                      : downloadable.filter((m) => ramTier(m) !== 'wontFit')
                    const comingSoonModels = models.filter((m) => m.availability === 'coming_soon')
                    const rows: Array<[string, string, ModelEntry[]]> = [
                      [
                        'On this device',
                        group ? `${group} on this device` : 'Models on this device',
                        localModels
                      ],
                      [
                        'Remote',
                        group ? `Remote ${group.toLowerCase()}` : 'Remote models',
                        remoteModels
                      ],
                      [
                        'Available to download',
                        group ? `${group} available to download` : 'Models available to download',
                        availableModels
                      ],
                      [
                        'Coming soon',
                        group ? `${group} coming soon` : 'Computer Use models coming soon',
                        comingSoonModels
                      ]
                    ]
                    const sections = rows.map(([heading, label, list]) => {
                      if (list.length === 0) return null
                      const collection = renderCollection(
                        label,
                        list.map((m) => renderCard(m)),
                        CARD_GRID
                      )
                      // A heading over a single model is noise; the list keeps its name for readers.
                      return list.length === 1 ? (
                        <div key={label} className="pt-6 first:pt-4">
                          {collection}
                        </div>
                      ) : (
                        <Section
                          key={label}
                          label={group ? label : heading}
                          className="pt-6 first:pt-4"
                        >
                          {collection}
                        </Section>
                      )
                    })
                    return (
                      <>
                        {sections}
                        {tooBig.length > 0 && (
                          <div className="pt-4">
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => setShowTooBig((shown) => !shown)}
                              className="text-xs text-neutral-500"
                            >
                              {showTooBig
                                ? `Hide models too big for this ${deviceNoun()}`
                                : `Show ${tooBig.length} more, too big for this ${deviceNoun()}`}
                            </Button>
                          </div>
                        )}
                      </>
                    )
                  }
                  if (activeKind !== 'computer_use')
                    return (
                      <>
                        {activeKind === 'text' && <ConsumerIndex className="mt-4" />}
                        {activeKind === 'text' && <BoostPromo surface="models" className="mt-4" />}
                        {showPicks && (
                          <Section label={`For this ${deviceNoun()}`} className="pt-4">
                            {renderCollection(
                              `Picks for this ${deviceNoun()}`,
                              picks.map(({ label, model }) =>
                                renderCard(
                                  displayedModels.find((m) => (m.quantOf ?? m.id) === model.id) ??
                                    model,
                                  false,
                                  label
                                )
                              ),
                              PICK_GRID
                            )}
                          </Section>
                        )}
                        {cardRows(displayedModels)}
                      </>
                    )
                  // Tasks: grounding specialists and decision models are different jobs, run side by
                  // side, so they are listed apart.
                  const groups: Array<[string, ModelEntry[]]> = [
                    ['Grounding specialists', displayedModels.filter((m) => !isDecisionModel(m))],
                    ['Decision models', displayedModels.filter((m) => isDecisionModel(m))]
                  ]
                  return (
                    <>
                      {groups.map(([group, models]) =>
                        models.length > 0 ? (
                          // One heading per group: each row's label already names the job
                          // ("Grounding specialists on this device"), so no title above it.
                          <section key={group} aria-label={group}>
                            {cardRows(models, group)}
                          </section>
                        ) : null
                      )}
                    </>
                  )
                })()
              )}
            </div>
          </div>
        )}

      {/* Detail slide-over */}
      <AnimatePresence>
        {detail &&
          (() => {
            const m = detail
            const isLocal = m.id.startsWith('local:')
            const hfRepo =
              engineModelSource(m.id)?.repoId ?? huggingFaceRepoFor(m.sourceModelId ?? m.id)
            const hfUrl =
              !isLocal && hfRepo.includes('/') ? `https://huggingface.co/${hfRepo}` : null
            const ownInstalled = installed.includes(m.id)
            const ownDownload = progress[m.id]
            const ownDownloading =
              ownDownload && ownDownload.status !== 'completed' && ownDownload.status !== 'failed'
            const sizeState = ({ version }: ModelSize): SizeState => ({
              installed: !!version && installed.includes(version.id),
              active: !!version && isActive(version.id),
              progress: version && progress[version.id]
            })
            const isHere = (size: ModelSize): boolean => {
              const { installed: has, progress: job } = sizeState(size)
              return has || (!!job && job.status !== 'completed')
            }
            const page = modelPage(
              modelSizes(detailFiles, detailFileGuidance, engineVersions, ramGb),
              {
                picked: pickedEngine,
                ggufInstalled: ownInstalled && !engineModelSource(m.id),
                isHere
              }
            )
            // The page's one next step is about the engine it shows: that engine's size on its way or here, else its
            // recommended one. The GGUF is the model itself.
            const shownSizes = page.group
              ? [...page.group.choices.map((choice) => choice.item), ...page.group.rest]
              : []
            const version = (
              shownSizes.find((size) => size.version && isActive(size.version.id)) ??
              shownSizes.find(isHere) ??
              page.group?.choices.find((choice) => choice.word === 'Recommended')?.item ??
              shownSizes[0]
            )?.version
            // An engine's copy can leave out the part that reads photos.
            const shownKind =
              m.kind === 'vision' && version?.readsImages === false ? 'text' : m.kind
            const target: ShownModel = version
              ? {
                  ...m,
                  id: version.id,
                  files: [
                    { name: version.id, url: '', sizeBytes: version.sizeBytes, role: 'primary' }
                  ],
                  missingBytes: undefined
                }
              : m
            const bytes = totalBytes(target)
            const isInstalled = installed.includes(target.id)
            const active = isActive(target.id)
            const prog = progress[target.id]
            const downloading = prog && prog.status !== 'completed' && prog.status !== 'failed'
            const comingSoon = m.availability === 'coming_soon'
            const quantChoices = (m.quantOptions?.length ?? 0) > 1 ? m.quantOptions! : null
            const pickLabel = pickLabelFor(m)
            const tags = tagsFor(m, pickLabel)
            const { status: downloadStatus, bar: downloadBar } = downloadState(target)
            const rows: [string, string | null][] = [
              ['Source', m.org || (isLocal ? 'Imported' : '—')],
              ['Parameters', m.params ? formatParams(m.params) : null],
              ['Released', fmtReleaseDate(m.releaseDate) || null],
              [
                'Runs',
                ramGb && bytes > 0 ? fitLabel(catalogFitTier(bytes / 1e9, ramGb, m.minRamGb)) : null
              ],
              ['Download', sizeLine(target)]
            ]
            const standing = modelStanding(m.sourceModelId ?? m.id, bestModel?.id)
            return (
              <SidePanel
                ariaLabel={`${m.name} details`}
                onClose={closeDetail}
                className="w-[26vw] min-w-[380px] font-mono"
              >
                <div className="flex items-start justify-between gap-3 border-b border-neutral-800 px-5 py-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {isOffGridModel(m.id) && (
                        <img
                          src={offGridLogo}
                          alt="Made by Off Grid AI"
                          title="Made by Off Grid AI"
                          className="size-3.5 shrink-0 rounded-[3px]"
                        />
                      )}
                      <h2 className="truncate text-sm text-white">
                        {quantChoices ? quantChoices[0]!.name : m.name}
                      </h2>
                      {pickLabel && pickChip(pickLabel)}
                      <span className="flex items-center gap-1">
                        <ModelCapabilityIcons model={{ ...m, kind: shownKind }} />
                      </span>
                    </div>
                  </div>
                  <IconTip label="Close">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label="Close"
                      onClick={closeDetail}
                      className="text-neutral-400 hover:text-white"
                    >
                      <IconX className="h-3.5 w-3.5" />
                    </Button>
                  </IconTip>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                  {isActive(m.id) ? (
                    <FasterAnswersLater className="mb-3 rounded-xl border border-border/60" />
                  ) : null}
                  {isChatKind(m.kind) && !m.remoteServerId && !isLocal ? (
                    <ModelStory
                      id={m.sourceModelId ?? m.id}
                      madeFrom={m.madeFrom}
                      readsPhotos={shownKind === 'vision'}
                      paramsBillion={m.params}
                      downloads={m.downloads}
                      likes={m.likes}
                      description={m.description}
                      bestHere={standing === 'best-here'}
                      smarter={
                        bestModel && standing === 'smarter-one-runs'
                          ? {
                              id: bestModel.sourceModelId ?? bestModel.id,
                              name: bestModel.name,
                              onOpen: () => openDetail(bestModel)
                            }
                          : undefined
                      }
                    />
                  ) : (
                    m.description && (
                      <p className="text-xs leading-relaxed text-neutral-300">{m.description}</p>
                    )
                  )}
                  {comingSoon && (
                    <div className="mt-3 rounded border border-amber-400/30 bg-amber-400/5 px-3 py-2">
                      <p className="text-[11px] uppercase tracking-wide text-amber-400">
                        Coming soon
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-neutral-400">
                        {m.availabilityNote ?? 'Support is still being prepared and tested.'}
                      </p>
                    </div>
                  )}
                  {/* The one next step for this model, beside its facts rather than at the foot of an
                      empty panel. */}
                  <div className="mt-3 flex items-center gap-2">
                    {comingSoon ? (
                      <span className="text-xs text-neutral-500">
                        Download and Use unlock after support is fully tested.
                      </span>
                    ) : active ? (
                      <span className="flex items-center gap-1 text-xs text-green-500">
                        <IconCircleCheck className="h-4 w-4" /> Active
                      </span>
                    ) : isInstalled ? (
                      <>
                        <button
                          onClick={() => {
                            void activateModel(target.id)
                            closeDetail()
                          }}
                          disabled={!!switching}
                          className="rounded border border-neutral-700 px-3 py-2 text-xs text-white transition-all duration-150 hover:border-green-500 hover:text-emerald-500 active:scale-95 disabled:opacity-50"
                        >
                          Use this model
                        </button>
                        {!m.id.startsWith('external:') && (
                          <IconTip label="Delete">
                            <Button
                              size="icon-sm"
                              variant="outline"
                              aria-label="Delete"
                              onClick={() => {
                                void removeModel(
                                  target.id,
                                  version
                                    ? `${m.name} (${CHAT_ENGINE_NAMES[version.format]})`
                                    : m.name
                                )
                                closeDetail()
                              }}
                              className="border-neutral-800 text-neutral-500 hover:border-red-500/60 hover:text-red-400"
                            >
                              <IconTrash className="h-3.5 w-3.5" />
                            </Button>
                          </IconTip>
                        )}
                      </>
                    ) : downloading ? (
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex items-center gap-2">
                          {downloadStatus}
                          <IconTip label="Cancel">
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label="Cancel"
                              onClick={() => cancelDownload(target.id)}
                              className="text-neutral-400 hover:text-red-400"
                            >
                              <IconX className="h-3.5 w-3.5" />
                            </Button>
                          </IconTip>
                        </div>
                        {downloadBar}
                      </div>
                    ) : prog?.status === 'failed' ? (
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        {downloadStatus}
                        <button
                          onClick={() => retryDownload(target.id)}
                          className="flex shrink-0 items-center gap-1 rounded border border-neutral-700 px-3 py-2 text-xs text-white transition-all duration-150 hover:border-green-500 hover:text-emerald-500 active:scale-95"
                        >
                          <IconRefresh className="h-3.5 w-3.5" /> Retry
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => {
                          if (version) {
                            download(version.id)
                          } else if (!models.some((catalogModel) => catalogModel.id === m.id)) {
                            // A search result downloads its recommended size; the list above offers the rest.
                            const recommended = detailFiles.find(
                              (file) => detailFileGuidance.get(file.fileName)?.recommended
                            )
                            if (!recommended) return
                            setChosenVariants((chosen) => ({
                              ...chosen,
                              [m.id]: recommended.fileName
                            }))
                            download(m.id, recommended.fileName)
                          } else {
                            download(m.id)
                          }
                          closeDetail()
                        }}
                        disabled={
                          !version &&
                          !models.some((catalogModel) => catalogModel.id === m.id) &&
                          !detailFiles.some(
                            (file) => detailFileGuidance.get(file.fileName)?.recommended
                          )
                        }
                        className="flex items-center gap-1 rounded border border-neutral-700 px-3 py-2 text-xs text-white transition-all duration-150 hover:border-green-500 hover:text-emerald-500 active:scale-95"
                      >
                        <IconDownload className="h-3.5 w-3.5" /> Download
                      </button>
                    )}
                  </div>
                  {tags.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1">{tags.map(tagChip)}</div>
                  )}
                  <dl className="mt-3 grid grid-cols-3 gap-x-4 gap-y-2">
                    {rows
                      .filter(([, v]) => v)
                      .map(([k, v]) => (
                        <div key={k} className={k === 'Download' ? 'col-span-3' : undefined}>
                          <dt className="text-[11px] uppercase tracking-wide text-neutral-600">
                            {k}
                          </dt>
                          <dd className="text-xs text-neutral-200">{v}</dd>
                        </div>
                      ))}
                  </dl>
                  {quantChoices && (
                    <section aria-label="Quantization" className="mt-3">
                      <p className="text-[11px] uppercase tracking-wide text-neutral-600">
                        Quantization
                      </p>
                      <div role="radiogroup" aria-label="Quantization" className="mt-1 space-y-1">
                        {quantChoices.map((option) => {
                          const chosen = option.id === m.id
                          const optionState = isActive(option.id)
                            ? 'Active'
                            : installed.includes(option.id)
                              ? 'Installed'
                              : option.id === recommendedImageId
                                ? 'Recommended for you'
                                : null
                          return (
                            <button
                              key={option.id}
                              type="button"
                              role="radio"
                              aria-checked={chosen}
                              onClick={() => setDetail({ ...option, quantOptions: quantChoices })}
                              className={`flex w-full items-center justify-between gap-2 rounded border px-3 py-2 text-left transition-colors duration-150 ${
                                chosen
                                  ? 'border-green-500/60 bg-green-500/5'
                                  : 'border-neutral-800 hover:border-neutral-600'
                              }`}
                            >
                              <span className="min-w-0">
                                <span className="block text-xs text-neutral-200">
                                  {option.quantLabel ?? option.quant ?? option.name}
                                </span>
                                <span className="block text-xs text-neutral-500">
                                  {[option.quant, sizeLine(option)].filter(Boolean).join(' · ')}
                                </span>
                              </span>
                              {optionState && (
                                <span className="shrink-0 text-[11px] uppercase tracking-wide text-green-500">
                                  {optionState}
                                </span>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    </section>
                  )}
                  {hfUrl && (
                    <button
                      onClick={() =>
                        (
                          window as { api?: { openExternal?: (u: string) => void } }
                        ).api?.openExternal?.(hfUrl)
                      }
                      className="mt-3 flex items-center gap-1 text-xs text-green-500 transition-colors duration-150 hover:text-emerald-500"
                    >
                      <IconExternalLink className="h-3 w-3" /> View on Hugging Face
                    </button>
                  )}
                  {isKevModel(m.id) &&
                    (() => {
                      const format = kevFormat(m)
                      return (
                        <section
                          aria-label="Kev model format"
                          className="mt-3 border-t border-neutral-800 pt-3"
                        >
                          <h3 className="text-[11px] uppercase tracking-wide text-neutral-400">
                            Model format
                          </h3>
                          <p className="mt-2 text-xs leading-relaxed text-neutral-400">
                            Kev uses the original {format.base} SafeTensors weights. The{' '}
                            {format.chat} GGUF chat model cannot be reused. GGUF contains quantized
                            weights for llama.cpp, while Kev loads SafeTensors through MLX or Torch.
                          </p>
                          <p className="mt-2 text-xs leading-relaxed text-neutral-500">
                            One Qwen base: {format.baseSize} across {format.shards}, plus a{' '}
                            {format.adapterSize} Kev adapter. If the compatible SafeTensors base is
                            already on this device, Off Grid AI reuses it.
                          </p>
                        </section>
                      )
                    })()}
                  {hfUrl &&
                    !isKevModel(m.id) &&
                    (['text', 'vision', 'computer_use'].includes(m.kind) ||
                      !models.some((catalogModel) => catalogModel.id === m.id)) && (
                      <section
                        aria-label="Engines and sizes"
                        className="mt-3 border-t border-neutral-800 pt-3"
                      >
                        {detailFilesLoading && (
                          <p className="text-xs text-neutral-500">Loading available files…</p>
                        )}
                        {detailFilesError && (
                          <p role="alert" className="text-xs text-red-400">
                            {detailFilesError}
                          </p>
                        )}
                        {!detailFilesLoading &&
                          !detailFilesError &&
                          (m.kind === 'video'
                            ? detailFiles.length
                            : detailFileGuidance.size + engineVersions.length) === 0 && (
                            <p className="text-xs text-neutral-500">
                              No downloadable sizes in this repository.
                            </p>
                          )}
                        {m.kind === 'video' ? (
                          <ul className="space-y-2">
                            {detailFiles.map((file) => (
                              <li
                                key={file.fileName}
                                className="flex items-center justify-between gap-2 rounded border border-neutral-800 px-3 py-2"
                              >
                                <p className="min-w-0 text-xs text-neutral-200">
                                  {[file.quant, formatSize(file.sizeBytes)]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </p>
                                <IconTip label="Download">
                                  <Button
                                    size="icon-xs"
                                    variant="ghost"
                                    onClick={() => downloadSize(m.id, file.fileName)}
                                    disabled={comingSoon || !!ownDownloading || !!detailFilesError}
                                    aria-label={`Download ${m.name}, ${file.quant || formatSize(file.sizeBytes)}`}
                                    className="shrink-0 text-neutral-300 hover:text-green-500 disabled:cursor-not-allowed disabled:opacity-40"
                                  >
                                    <IconDownload className="h-3.5 w-3.5" />
                                  </Button>
                                </IconTip>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <ModelSizes
                            key={m.id}
                            modelName={m.name}
                            chooseEngine={m.kind === 'text' || m.kind === 'vision'}
                            page={page}
                            onEngine={setPickedEngine}
                            isHere={isHere}
                            // The panel's own row above says how the GGUF is doing: it goes by the model, not the size.
                            stateOf={sizeState}
                            formatSize={formatSize}
                            busy={!!switching}
                            // A version for another engine needs nothing from the GGUF file list.
                            canDownload={({ version }) =>
                              !comingSoon && !ownDownloading && (!!version || !detailFilesError)
                            }
                            onDownload={({ version, file }) =>
                              version ? download(version.id) : file && downloadSize(m.id, file)
                            }
                            onCancel={({ version }) => version && cancelDownload(version.id)}
                            onUse={({ version }) => version && void activateModel(version.id)}
                            onDelete={({ version }) =>
                              version &&
                              void removeModel(
                                version.id,
                                `${m.name} (${CHAT_ENGINE_NAMES[version.format]})`
                              )
                            }
                          />
                        )}
                      </section>
                    )}
                </div>
              </SidePanel>
            )
          })()}
      </AnimatePresence>
    </PageShell>
  )
}
