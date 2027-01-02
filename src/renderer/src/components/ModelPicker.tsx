import { useRuntimeBackends } from '../hooks/useRuntimeBackends'
import {
  canonicalModelId,
  modelCapabilities,
  modelDisplayName,
  modelSizeLabel,
  type ModelFile as CatalogModelFile
} from '@offgrid/models'
import {
  modelRuntimeBackend,
  runtimeBackendLabel,
  type RuntimeId
} from '../../../shared/runtime-backends'
import { Fragment, useCallback, useEffect, useState } from 'react'
import { Cpu, GearSix, X } from '@phosphor-icons/react'
import { AnimatePresence, motion } from 'motion/react'
import { ListRow } from '@offgrid/operator-ui/operator/list-row'
import { Section } from '@offgrid/operator-ui/operator/experience'
import { SidePanel } from './SidePanel'
import { ModelCapabilityIcons } from './ModelCapabilityIcons'
import { Button } from './ui/button'
import { IconTip } from './IconTip'
import { EngineTag } from './EngineTag'
import { chatEngineOfModel } from '../../../shared/engine-model-id'
import { openModelSettingsPanel } from '@renderer/lib/model-settings-panel'
import { TaskLineups } from './TaskLineups'
import { ActiveModelSlot, type UnloadStatus } from './ActiveModelSlot'
import { isStagedDecisionModel, useTaskRoles } from '../lib/task-roles'
import { resolveActiveTextModel } from '../lib/model-summary'
import { invalidateLlmSettings } from '../lib/settings-invalidation'
import { Field, FieldError } from '@offgrid/operator-ui/operator/coss/field'
import { useRendererEntitlement } from '../bootstrap/useRendererEntitlement'
import { VideoProUpsell } from './VideoProUpsell'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = (): any => (window as any).api

interface ModelFile {
  name: string
  role?: CatalogModelFile['role']
  sizeBytes?: number
}
interface ModelEntry {
  id: string
  name: string
  kind: string
  files?: ModelFile[]
  remoteServerId?: string
  grounder?: boolean
  tags?: string[]
  availability?: 'ready' | 'coming_soon'
  // Read by the shared capability rule (catalog fields, plus tools/reasoning from the template).
  sourceModelId?: string
  params?: number
  imageModes?: string[]
  engine?: string
  tools?: boolean
  reasoning?: boolean
}

// The text/vision LLM is selected by catalog id (it reloads llama-server); image
// and transcription runtimes resolve by FILENAME on disk; voice is one engine.
const MODALITIES: {
  label: string
  kinds: string[]
  mode: 'text' | 'image' | 'video' | 'speech' | 'transcription'
}[] = [
  { label: 'Text & Vision', kinds: ['text', 'vision'], mode: 'text' },
  { label: 'Image', kinds: ['image'], mode: 'image' },
  { label: 'Video', kinds: ['video'], mode: 'video' },
  { label: 'Voice', kinds: ['voice', 'speech'], mode: 'speech' },
  { label: 'Transcription', kinds: ['transcription'], mode: 'transcription' }
]
type PickerMode = (typeof MODALITIES)[number]['mode']

// Picker mode -> runtime Modality (the id the unload/residency seam uses). One map,
// so the composer chip / panel / any future surface all resolve unload the same way.
const MODE_TO_MODALITY: Record<PickerMode, string> = {
  text: 'llm',
  image: 'image',
  video: 'video',
  speech: 'tts',
  transcription: 'stt'
}

function primaryFile(m: ModelEntry): string {
  return m.files?.find((f) => f.role === 'primary')?.name ?? m.files?.[0]?.name ?? m.id
}

function primaryVariant(m: ModelEntry): string | null {
  const file = primaryFile(m)
  if (!file.toLowerCase().endsWith('.gguf')) return null
  return file.slice(0, -'.gguf'.length).split('-').at(-1) ?? null
}

// The right side of a dropdown row: capability icons, then the size. Undefined when nothing to say.
function optionMeta(m: ModelEntry): React.ReactNode {
  const size = modelSizeLabel(m)
  const icons = modelCapabilities(m).length ? <ModelCapabilityIcons model={m} /> : null
  const engine = chatEngineOfModel(m)
  if (!size && !icons && !engine) return undefined
  return (
    <>
      {engine ? <EngineTag engine={engine} /> : null}
      {icons}
      {size ? <span className="tabular-nums">{size}</span> : null}
    </>
  )
}

/** Beside the chosen model's name: its engine, then what it can do. */
function activeMarks(m: ModelEntry): React.ReactNode {
  const engine = chatEngineOfModel(m)
  const icons = modelCapabilities(m).length ? <ModelCapabilityIcons model={m} /> : null
  return engine || icons ? (
    <>
      {engine ? <EngineTag engine={engine} /> : null}
      {icons}
    </>
  ) : null
}

function openSettings(onClose: () => void): void {
  onClose()
  openModelSettingsPanel('model')
}

export function ModelPicker({ onClose }: { onClose: () => void }): React.ReactElement {
  const backends = useRuntimeBackends()
  const backendFor = (id: RuntimeId, modelIds: string[]): string =>
    runtimeBackendLabel(modelRuntimeBackend(backends, id, modelIds))
  const [models, setModels] = useState<ModelEntry[]>([])
  const [installed, setInstalled] = useState<string[]>([])
  // The active selection per modality: id for text, filename for image/STT.
  const [active, setActive] = useState<Record<string, string | null>>({})
  const [activeIds, setActiveIds] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<string | null>(null)
  const [selectionError, setSelectionError] = useState<string | null>(null)
  const [unload, setUnload] = useState<Record<string, UnloadStatus>>({})
  const [taskRoles, reloadTaskRoles] = useTaskRoles()
  // Video is Pro: free users see the upsell instead of video models.
  const { isPro } = useRendererEntitlement()
  // Search (embedding) model: the active one and the ones on disk.
  const [embedding, setEmbedding] = useState<{
    active: string
    models: { id: string; name: string }[]
  } | null>(null)
  const loadEmbedding = useCallback(async () => {
    const [choices, storage] = await Promise.all([
      api().getEmbeddingModelChoices?.(),
      api().getStorageInfo?.()
    ])
    if (!choices) return
    const onDisk: { id: string; kind?: string }[] = storage?.models ?? []
    const names = new Map<string, string>(
      (choices.models as { id: string; name: string }[]).map((m) => [m.id, m.name])
    )
    const ids = new Set(onDisk.filter((m) => m.kind === 'embedding').map((m) => m.id))
    ids.add(choices.active)
    setEmbedding({
      active: choices.active,
      models: [...ids].map((id) => ({ id, name: names.get(id) ?? modelDisplayName(id) ?? id }))
    })
  }, [])
  useEffect(() => {
    void loadEmbedding()
    return api().onEmbeddingRebuildStatusChanged?.((status: { phase: string }) => {
      if (['done', 'error', 'restored'].includes(status.phase)) void loadEmbedding()
    })
  }, [loadEmbedding])
  const chooseEmbedding = async (id: string): Promise<void> => {
    setBusy(id)
    setSelectionError(null)
    try {
      // Main asks first: a change rebuilds the search index.
      const result = await api().chooseEmbeddingModel?.(id)
      if (result?.error) throw new Error(result.error)
      await loadEmbedding()
    } catch (error) {
      setSelectionError(error instanceof Error ? error.message : 'Could not select the model.')
    } finally {
      setBusy(null)
    }
  }
  const load = useCallback(async () => {
    const cat = await api().getModelCatalog?.()
    const catalogModels: ModelEntry[] = cat?.models ?? []
    setModels(catalogModels)
    setInstalled((await api().getInstalledModels?.()) ?? [])
    const text = await api().getActiveModel?.()
    const modal = (await api().getActiveModalities?.()) ?? {}
    const nextActiveIds = new Set<string>((await api().getActiveModelIds?.()) ?? [])
    const remoteTextActive = resolveActiveTextModel(catalogModels, text, nextActiveIds).remote
    // With no saved pick, the image and video engines still use one (the first installed): show
    // that one, as Settings does, rather than "None selected" while it makes every picture.
    const [imageStatus, videoStatus] = await Promise.all([
      api()
        .imageGenStatus?.()
        .catch(() => null),
      api()
        .videoGenStatus?.()
        .catch(() => null)
    ])
    setActiveIds(nextActiveIds)
    setActive({
      text: remoteTextActive ? null : (text ?? modal.text ?? null),
      image: modal.image ?? imageStatus?.active ?? null,
      video: modal.video ?? videoStatus?.active ?? null,
      speech: modal.speech ?? null,
      transcription: modal.transcription ?? null,
      computer_use: modal.computer_use ?? null
    })
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const setUnloadStatus = (mode: string, status: UnloadStatus): void =>
    setUnload((s) => ({ ...s, [mode]: status }))
  const clearUnloadStatus = (mode: string): void =>
    setUnload((s) => {
      if (!(mode in s)) {
        return s
      }
      const next = { ...s }
      delete next[mode]
      return next
    })

  const choose = async (mode: PickerMode, m: ModelEntry): Promise<void> => {
    setBusy(m.id)
    setSelectionError(null)
    clearUnloadStatus(mode) // re-selecting reloads this modality on next use
    try {
      if (mode === 'text') {
        const result = await api().activateModel?.(m.id, undefined, 'model_picker')
        if (!result?.success) {
          throw new Error(result?.error ?? 'Model selection is unavailable. Restart the app.')
        }
        if (result.success) {
          setActive((current) => ({ ...current, text: m.remoteServerId ? null : m.id }))
          setActiveIds(new Set((await api().getActiveModelIds?.()) ?? []))
          await load()
          invalidateLlmSettings()
        }
      } else {
        // The other engines load a file by name. Which of its files a voice uses is the voice's own matter.
        const saved = mode === 'speech' ? m.id : primaryFile(m)
        if (m.remoteServerId) {
          const result = await api().activateModel?.(m.id, undefined, 'model_picker')
          if (!result?.success) {
            throw new Error(result?.error ?? 'Model selection is unavailable. Restart the app.')
          }
          await load()
        } else {
          await api().setActiveModalModel?.(mode, saved, 'model_picker')
          setActive((a) => ({ ...a, [mode]: saved }))
        }
      }
    } catch (error) {
      setSelectionError(error instanceof Error ? error.message : 'Could not select the model.')
    } finally {
      setBusy(null)
    }
  }

  // Unload one modality's model from memory now (frees RAM; reloads on next use).
  // Independent per modality — writes only this mode's status.
  const unloadModel = async (mode: PickerMode): Promise<void> => {
    const bridge = api()
    if (typeof bridge?.unloadRuntime !== 'function') {
      // Preload method missing — surface it instead of a silent no-op (there'd be no
      // IPC call and no log). Happens until the app is restarted after preload changed.
      setUnloadStatus(mode, 'error')
      console.error('[models] unloadRuntime is unavailable — restart the app')
      return
    }
    setUnloadStatus(mode, 'unloading')
    try {
      const freed = await bridge.unloadRuntime(MODE_TO_MODALITY[mode])
      console.log(
        `[models] unload ${mode} (${MODE_TO_MODALITY[mode]}):`,
        freed ? 'freed' : 'nothing loaded'
      )
      setUnloadStatus(mode, 'unloaded')
    } catch (e) {
      console.error('[models] unload failed', e)
      setUnloadStatus(mode, 'error')
    }
  }

  return (
    <SidePanel ariaLabel="Active models" onClose={onClose} className="w-[max(30vw,420px)]">
      <div className="flex items-center justify-between gap-4 border-b border-neutral-900 px-6 py-4">
        <div className="flex items-center gap-2 text-sm text-white">
          <Cpu className="h-4 w-4 text-green-500" aria-hidden /> Active models
        </div>
        <div className="flex items-center gap-1">
          <IconTip label="Settings">
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Settings"
              onClick={() => openSettings(onClose)}
            >
              <GearSix className="h-4 w-4" />
            </Button>
          </IconTip>
          <Button type="button" size="icon-sm" variant="ghost" onClick={onClose} aria-label="Close">
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>
      <div className="flex-1 space-y-6 overflow-y-auto px-6 py-4">
        <AnimatePresence initial={false}>
          {selectionError && (
            <motion.div
              key="selection-error"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <Field invalid>
                <FieldError match role="alert">
                  {selectionError}
                </FieldError>
              </Field>
            </motion.div>
          )}
        </AnimatePresence>
        {/* Same order as the Models screen's tabs: Text, Image, Tasks, Voice, Transcription. */}
        {MODALITIES.flatMap(({ label, kinds, mode }) => {
          if (mode === 'video' && !isPro)
            return (
              <ActiveModelSlot
                key={mode}
                ariaLabel={label}
                label={label}
                active={null}
                empty={<VideoProUpsell onOpen={onClose} />}
              />
            )
          const list = models.filter(
            (m) => kinds.includes(m.kind) && installed.includes(m.id) && !isStagedDecisionModel(m)
          )
          const duplicateNames = new Set(
            list
              .filter((m, index) =>
                list.some((other, otherIndex) => otherIndex !== index && other.name === m.name)
              )
              .map((m) => m.name)
          )
          const cur = active[mode]
          const isActive = (m: ModelEntry): boolean =>
            mode === 'text'
              ? m.remoteServerId
                ? activeIds.has(m.id)
                : cur === m.id
              : // Media picks are saved as a file name or, from older builds, a catalog id.
                cur === primaryFile(m) ||
                cur === m.id ||
                (!!cur && canonicalModelId(cur, { catalog: models }) === m.id)
          const current = list.find(isActive) ?? null
          const optionLabel = (m: ModelEntry): string =>
            [
              m.name,
              duplicateNames.has(m.name) ? primaryVariant(m) : null,
              m.remoteServerId ? 'Remote' : null
            ]
              .filter(Boolean)
              .join(' · ')
          return (
            <ActiveModelSlot
              key={mode}
              ariaLabel={label}
              label={label}
              busy={busy !== null && list.some((m) => m.id === busy)}
              empty={`No ${label.toLowerCase()} model downloaded — get one in Models.`}
              active={
                current
                  ? {
                      name: current.name,
                      remote: !!current.remoteServerId,
                      capabilities: activeMarks(current),
                      detail: current.remoteServerId
                        ? null
                        : mode === 'video'
                          ? 'Local · loads for each clip'
                          : backendFor(mode === 'text' ? 'chat' : mode, [
                              current.id,
                              primaryFile(current),
                              ...(mode === 'speech' ? ['Kokoro'] : [])
                            ])
                    }
                  : null
              }
              unload={
                current && !current.remoteServerId && mode !== 'video'
                  ? { status: unload[mode], onUnload: () => void unloadModel(mode) }
                  : undefined
              }
              select={{
                id: `active-model-${mode}`,
                label: `${label} model`,
                value: current?.id ?? '',
                disabled: busy !== null,
                options: list.map((m) => ({
                  value: m.id,
                  label: optionLabel(m),
                  meta: optionMeta(m)
                })),
                onValueChange: (id) => {
                  const next = list.find((m) => m.id === id)
                  if (next && next.id !== current?.id) void choose(mode, next)
                }
              }}
            />
          )
        }).flatMap((slot, index) =>
          index === 2
            ? [
                <Fragment key="tasks">
                  <TaskLineups
                    view={taskRoles}
                    models={models}
                    installed={installed}
                    onChanged={async () => {
                      await reloadTaskRoles()
                      await load()
                    }}
                    localDetail={(slot) =>
                      backendFor(
                        slot.role === 'reasoner'
                          ? 'chat'
                          : slot.role === 'decision'
                            ? 'decision'
                            : 'grounding',
                        [
                          slot.modelId,
                          ...(models.find((m) => m.id === slot.modelId)?.files ?? []).map(
                            (f) => f.name
                          )
                        ]
                      )
                    }
                  />
                </Fragment>,
                slot
              ]
            : [slot]
        )}
        {embedding ? (
          <ActiveModelSlot
            ariaLabel="Embeddings"
            label="Embeddings"
            does="Search and RAG"
            busy={busy !== null && embedding.models.some((m) => m.id === busy)}
            active={{
              name:
                embedding.models.find((m) => m.id === embedding.active)?.name ?? embedding.active,
              detail: runtimeBackendLabel(backends.find((value) => value.id === 'embeddings'))
            }}
            select={{
              id: 'active-model-embedding',
              label: 'Search model',
              value: embedding.active,
              disabled: busy !== null,
              options: embedding.models.map((m) => ({ value: m.id, label: m.name })),
              onValueChange: (id) => {
                if (id !== embedding.active) void chooseEmbedding(id)
              }
            }}
          />
        ) : (
          <section aria-label="Embeddings">
            <Section label="Embeddings">
              <ListRow
                title="Search and RAG"
                meta={runtimeBackendLabel(backends.find((value) => value.id === 'embeddings'))}
                density="compact"
              />
            </Section>
          </section>
        )}
        <p className="text-xs leading-relaxed text-neutral-500">
          Your selected Text &amp; Vision model handles chat and supported vision work. Image,
          Video, Voice, Transcription, and Search use their selected models.
        </p>
      </div>
    </SidePanel>
  )
}
