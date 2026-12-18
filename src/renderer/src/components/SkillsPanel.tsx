import { useCallback, useEffect, useState } from 'react'
import { useRendererEntitlement } from '@renderer/bootstrap/useRendererEntitlement'
import { SidePanel } from './SidePanel'
import { AnimatePresence, motion } from 'motion/react'
import { Switch } from '@offgrid/operator-ui/operator/animate/switch'
import { Empty, EmptyContent, EmptyDescription } from '@offgrid/operator-ui/operator/coss/empty'
import { SettingsSelect } from './SettingsSelect'
import { ListRow } from '@offgrid/operator-ui/operator/list-row'
import { Plus, Trash, X } from '@phosphor-icons/react'
import { Button } from './ui/button'
import { IconTip } from './IconTip'

// Right-side panel to view, create, edit, and delete Skills — reusable
// instruction packs invoked from chat with /skill-name. Mirrors the ArtifactCanvas
// panel: fixed to the right, brutalist/emerald, fully on-device.

type TriggerKind = '' | 'schedule' | 'keyword' | 'event'
type Draft = {
  name: string
  description: string
  instructions: string
  originalName?: string
  // Automation (UI-flat; converted to the discriminated trigger on save):
  triggerKind: TriggerKind
  triggerConfig: string // schedule: 'HH:MM' · keyword: 'a, b' · event: 'calendar'|'approval'
  action: string
  connectors: boolean
}

const BLANK: Draft = {
  name: '',
  description: '',
  instructions: '',
  triggerKind: '',
  triggerConfig: '',
  action: '',
  connectors: true
}

type SkillDetails = NonNullable<Awaited<ReturnType<typeof window.api.getSkill>>>

function flattenTrigger(
  full: SkillDetails
): Pick<Draft, 'triggerKind' | 'triggerConfig' | 'action' | 'connectors'> {
  const t = full.trigger
  if (!t) return { triggerKind: '', triggerConfig: '', action: '', connectors: true }
  const action = typeof full.action === 'string' ? full.action : ''
  const connectors = full.connectors !== false
  if (t.kind === 'schedule' && typeof t.at === 'string')
    return { triggerKind: 'schedule', triggerConfig: t.at, action, connectors }
  if (
    t.kind === 'keyword' &&
    Array.isArray(t.keywords) &&
    t.keywords.every((k) => typeof k === 'string')
  )
    return {
      triggerKind: 'keyword',
      triggerConfig: t.keywords.join(', '),
      action,
      connectors
    }
  if (t.kind === 'event' && (['calendar', 'approval'] as readonly string[]).includes(t.on))
    return { triggerKind: 'event', triggerConfig: t.on, action, connectors }
  return { triggerKind: '', triggerConfig: '', action: '', connectors: true }
}

function buildTrigger(
  d: Draft
):
  | { kind: 'schedule'; at: string }
  | { kind: 'keyword'; keywords: string[] }
  | { kind: 'event'; on: 'calendar' | 'approval' }
  | null {
  if (d.triggerKind === 'schedule')
    return {
      kind: 'schedule',
      at: /^\d{1,2}:\d{2}$/.test(d.triggerConfig.trim()) ? d.triggerConfig.trim() : '08:00'
    }
  if (d.triggerKind === 'keyword')
    return {
      kind: 'keyword',
      keywords: d.triggerConfig
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    }
  if (d.triggerKind === 'event')
    return { kind: 'event', on: d.triggerConfig === 'approval' ? 'approval' : 'calendar' }
  return null
}

export function SkillsPanel({
  onClose,
  onChanged,
  initialSkillName
}: {
  onClose: () => void
  onChanged?: () => void
  initialSkillName?: string
}): React.JSX.Element {
  // Skill automation (triggers) is Pro; the free build shows manual packs only.
  const { isPro: isProBuild } = useRendererEntitlement()
  const [skills, setSkills] = useState<{ name: string; description: string }[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = (): void => {
    window.api
      .listSkills()
      .then((s) => setSkills(s))
      .catch(() => setSkills([]))
  }
  useEffect(refresh, [])

  const openSkill = useCallback(async (name: string): Promise<void> => {
    const full = await window.api.getSkill(name)
    if (full)
      setDraft({
        name: full.name,
        description: full.description,
        instructions: full.instructions,
        originalName: full.name,
        ...flattenTrigger(full)
      })
  }, [])

  useEffect(() => {
    if (initialSkillName) void openSkill(initialSkillName)
  }, [initialSkillName, openSkill])

  const save = async (): Promise<void> => {
    if (!draft || !draft.name.trim()) return
    setBusy(true)
    try {
      await window.api.saveSkill({
        name: draft.name,
        description: draft.description,
        instructions: draft.instructions,
        originalName: draft.originalName,
        trigger: buildTrigger(draft),
        action: draft.action,
        connectors: draft.connectors
      })
      refresh()
      onChanged?.()
      setDraft(null)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!draft?.originalName) {
      setDraft(null)
      return
    }
    setBusy(true)
    try {
      await window.api.deleteSkill(draft.originalName)
      refresh()
      onChanged?.()
      setDraft(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <SidePanel ariaLabel="Skills" onClose={onClose} className="w-[30vw] min-w-[420px]">
      <div className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
        <div className="flex items-center gap-2 text-sm text-neutral-200">
          <span className="rounded-sm bg-neutral-800 px-2 py-0.5 text-[10px] uppercase tracking-wide text-green-500">
            Skills
          </span>
          <span className="truncate">
            {draft ? draft.originalName || 'New skill' : `${skills.length} installed`}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {!draft && (
            <IconTip label="New skill">
              <Button
                size="icon-sm"
                variant="outline"
                aria-label="New skill"
                onClick={() => setDraft({ ...BLANK })}
                className="border-neutral-700 text-neutral-300 hover:border-green-500 hover:text-green-500"
              >
                <Plus />
              </Button>
            </IconTip>
          )}
          <IconTip label="Close">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Close"
              onClick={onClose}
              className="text-neutral-300 hover:text-white"
            >
              <X />
            </Button>
          </IconTip>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {draft ? (
          <div className="flex flex-col gap-3">
            <label className="text-[10px] uppercase tracking-wide text-neutral-500">
              Name <span className="text-neutral-600">(invoke with /name)</span>
            </label>
            <input
              autoFocus
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder="proofread"
              className="rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs text-neutral-200 placeholder-neutral-600 outline-none focus:border-green-500"
            />
            <label className="text-[10px] uppercase tracking-wide text-neutral-500">
              Description
            </label>
            <input
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              placeholder="What this skill does (shown in the / menu)"
              className="rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs text-neutral-200 placeholder-neutral-600 outline-none focus:border-green-500"
            />
            <label className="text-[10px] uppercase tracking-wide text-neutral-500">
              Instructions
            </label>
            <textarea
              value={draft.instructions}
              onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
              placeholder="The instructions the model follows when this skill is invoked…"
              rows={14}
              className="resize-none rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs leading-relaxed text-neutral-200 placeholder-neutral-600 outline-none focus:border-green-500"
            />

            {/* Automation (trigger → action) is a Pro feature — hidden in the free
                build, which has manual /skill packs only. */}
            {isProBuild && (
              <>
                <div className="mt-2 rounded-md border border-neutral-800 bg-neutral-900/30 p-3">
                  <label className="text-[10px] uppercase tracking-wide text-neutral-500">
                    Automation{' '}
                    <span className="text-neutral-600">(optional — run this skill on its own)</span>
                  </label>
                  <div className="mt-2">
                    <SettingsSelect
                      id="skill-trigger-kind"
                      label="Automation"
                      value={draft.triggerKind}
                      onValueChange={(value) =>
                        setDraft({ ...draft, triggerKind: value as TriggerKind })
                      }
                      options={[
                        { value: '', label: 'Manual only (invoke with /name)' },
                        { value: 'schedule', label: 'On a schedule (daily)' },
                        { value: 'keyword', label: 'When a keyword is captured' },
                        { value: 'event', label: 'On a new event' }
                      ]}
                    />
                  </div>

                  {draft.triggerKind === 'schedule' && (
                    <input
                      value={draft.triggerConfig}
                      onChange={(e) => setDraft({ ...draft, triggerConfig: e.target.value })}
                      placeholder="08:00"
                      className="mt-2 w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs text-neutral-200 placeholder-neutral-600 outline-none focus:border-green-500"
                    />
                  )}
                  {draft.triggerKind === 'keyword' && (
                    <input
                      value={draft.triggerConfig}
                      onChange={(e) => setDraft({ ...draft, triggerConfig: e.target.value })}
                      placeholder="invoice, payment, contract"
                      className="mt-2 w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs text-neutral-200 placeholder-neutral-600 outline-none focus:border-green-500"
                    />
                  )}
                  {draft.triggerKind === 'event' && (
                    <div className="mt-2">
                      <SettingsSelect
                        id="skill-trigger-event"
                        label="Event"
                        value={draft.triggerConfig || 'calendar'}
                        onValueChange={(value) => setDraft({ ...draft, triggerConfig: value })}
                        options={[
                          { value: 'calendar', label: 'New calendar event' },
                          { value: 'approval', label: 'New approval' }
                        ]}
                      />
                    </div>
                  )}

                  {draft.triggerKind && (
                    <>
                      <label className="mt-3 block text-[10px] uppercase tracking-wide text-neutral-500">
                        Action <span className="text-neutral-600">(what to do when it fires)</span>
                      </label>
                      <textarea
                        value={draft.action}
                        onChange={(e) => setDraft({ ...draft, action: e.target.value })}
                        placeholder="Summarize the new invoice and draft a reply to send for approval…"
                        rows={3}
                        className="mt-2 w-full resize-none rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs leading-relaxed text-neutral-200 placeholder-neutral-600 outline-none focus:border-green-500"
                      />
                      <label className="mt-3 flex cursor-pointer items-center gap-3 text-xs text-neutral-400">
                        <Switch
                          aria-label="Let it use connectors"
                          checked={draft.connectors}
                          onCheckedChange={(checked) => setDraft({ ...draft, connectors: checked })}
                        />
                        Let it use connectors (writes still require your approval)
                      </label>
                    </>
                  )}
                </div>
              </>
            )}

            <div className="mt-1 flex items-center justify-between">
              <div className="flex gap-2">
                <button
                  disabled={busy || !draft.name.trim()}
                  onClick={save}
                  className="rounded-md bg-green-600 px-3 py-2 text-xs text-white transition-colors hover:bg-green-500 disabled:opacity-40"
                >
                  Save
                </button>
                <button
                  onClick={() => setDraft(null)}
                  className="rounded-md border border-neutral-700 px-3 py-2 text-xs text-neutral-400 transition-colors hover:text-neutral-200"
                >
                  Cancel
                </button>
              </div>
              {draft.originalName && (
                <IconTip label="Delete">
                  <Button
                    size="icon-sm"
                    variant="outline"
                    aria-label="Delete"
                    disabled={busy}
                    onClick={remove}
                    className="border-red-500/40 text-red-400 hover:bg-red-500/10 hover:text-red-300"
                  >
                    <Trash />
                  </Button>
                </IconTip>
              )}
            </div>
          </div>
        ) : skills.length === 0 ? (
          <Empty className="h-full">
            <EmptyDescription className="text-sm text-neutral-600">No skills yet.</EmptyDescription>
            <EmptyContent>
              <button
                onClick={() => setDraft({ ...BLANK })}
                className="rounded-md border border-neutral-700 px-3 py-2 text-xs text-neutral-300 transition-colors hover:border-green-500 hover:text-green-500"
              >
                Create your first skill
              </button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="flex flex-col divide-y divide-neutral-900">
            <AnimatePresence initial={false}>
              {skills.map((s) => (
                <motion.div
                  key={s.name}
                  layout
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
                >
                  <ListRow
                    title={`/${s.name}`}
                    description={s.description || undefined}
                    onSelect={() => openSkill(s.name)}
                  />
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        )}
      </div>
    </SidePanel>
  )
}
