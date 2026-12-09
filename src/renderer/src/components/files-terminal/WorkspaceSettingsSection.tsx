// Settings > Files and terminal: the folders the assistant can use, when it asks, what it may do
// without asking, the sandbox, and the folders it never looks in. Desktop layout: two columns.

import { useEffect, useState } from 'react'
import { FolderSimple, FolderSimplePlus, Plus, X } from '@phosphor-icons/react'
import { Switch } from '@offgrid/operator-ui/operator/animate/switch'
import type { PermissionMode, WorkspaceSettings } from '@offgrid/workspace'
import { Button } from '../ui/button'
import { SettingsRow } from '../SettingsRow'
import { MODE_LABELS, useWorkspaceSettings } from '../../lib/workspace-settings'

const OP_LABELS: Record<string, string> = {
  write: 'Edit files',
  copy: 'Copy',
  move: 'Move',
  rename: 'Rename',
  mkdir: 'New folders',
  trash: 'Move to Trash'
}

function Chip({
  children,
  onRemove,
  label
}: Readonly<{
  children: React.ReactNode
  onRemove: () => void
  label: string
}>): React.JSX.Element {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-background py-0.5 pl-2.5 pr-1 font-mono text-xs">
      <span className="truncate">{children}</span>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={label}
        title={label}
        onClick={onRemove}
      >
        <X className="size-3" />
      </Button>
    </span>
  )
}

function AddText({
  placeholder,
  onAdd,
  label
}: Readonly<{
  placeholder: string
  /** Resolves true once saved: the text stays in the box until then, so a failed save can be retried. */
  onAdd: (value: string) => Promise<boolean>
  label: string
}>): React.JSX.Element {
  const [value, setValue] = useState('')
  const submit = (): void => {
    const text = value.trim()
    if (!text) return
    void onAdd(text).then((saved) => saved && setValue((now) => (now.trim() === text ? '' : now)))
  }
  return (
    <form
      className="mt-2 flex items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <Button
        type="submit"
        size="icon-sm"
        variant="outline"
        aria-label={label}
        title={label}
        disabled={!value.trim()}
      >
        <Plus className="size-3.5" />
      </Button>
    </form>
  )
}

export function WorkspaceSettingsSection(): React.JSX.Element | null {
  const [settings, setLocal] = useWorkspaceSettings()
  const [sandbox, setSandbox] = useState<{ available: boolean; detail: string } | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  useEffect(() => {
    window.api.workspace
      ?.sandboxStatus()
      .then(setSandbox)
      .catch(() => undefined)
  }, [])
  if (!settings || !window.api.workspace) return null
  const api = window.api.workspace
  // Send only what changed. A save that fails puts back what main really has, and says so.
  const save = (next: WorkspaceSettings): void => {
    const patch = Object.fromEntries(
      Object.entries(next).filter(
        ([key, value]) => value !== settings[key as keyof WorkspaceSettings]
      )
    )
    setLocal(next)
    setSaveFailed(false)
    api.setSettings(patch).then(setLocal, () => {
      setSaveFailed(true)
      void api.getSettings().then(setLocal)
    })
  }
  // Lists change one item at a time in main, so two windows adding at once both keep theirs.
  const editList = (
    key: 'blocked' | 'commandRules' | 'fileRules',
    op: 'add' | 'remove',
    value: unknown
  ): Promise<boolean> => {
    const same = (item: unknown): boolean => JSON.stringify(item) === JSON.stringify(value)
    const list = settings[key] as unknown[]
    const next =
      op === 'add' ? (list.some(same) ? list : [...list, value]) : list.filter((i) => !same(i))
    setLocal({ ...settings, [key]: next } as WorkspaceSettings)
    setSaveFailed(false)
    return api.editList(key, op, value).then(
      (saved) => {
        setLocal(saved)
        return true
      },
      () => {
        setSaveFailed(true)
        void api.getSettings().then(setLocal)
        return false
      }
    )
  }
  const chatOnly = Object.values(settings.chatFolders).reduce((n, list) => n + list.length, 0)

  return (
    <div className="grid gap-x-10 gap-y-2 md:grid-cols-2">
      {saveFailed ? (
        <p role="alert" className="text-xs text-destructive md:col-span-2">
          That change was not saved. The settings below are what is saved; try again.
        </p>
      ) : null}
      <div className="divide-y divide-border/60">
        <SettingsRow
          label="Folders for every chat"
          hint="Off Grid AI can look in these in any chat. It asks before opening anything else."
        >
          <div className="flex flex-col gap-1">
            {settings.folders.length === 0 ? (
              <p className="text-xs text-muted-foreground">None yet.</p>
            ) : null}
            {settings.folders.map((folder) => (
              <div
                key={folder}
                className="group flex items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-accent/50"
              >
                <FolderSimple className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{folder}</span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Stop sharing ${folder}`}
                  title="Stop sharing"
                  onClick={() => void api.revokeFolder(folder)}
                >
                  <X className="size-3" />
                </Button>
              </div>
            ))}
            <div className="flex items-center gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void api.addFolder()}
              >
                <FolderSimplePlus className="size-3.5" /> Add a folder
              </Button>
              {chatOnly ? (
                <span className="text-xs text-muted-foreground">
                  {chatOnly} more shared with single chats
                </span>
              ) : null}
            </div>
          </div>
        </SettingsRow>

        <SettingsRow
          label="Before changes"
          hint="Looking inside your folders never asks. This decides when changes and commands do."
        >
          <div
            role="radiogroup"
            aria-label="Before changes"
            className="grid grid-cols-3 gap-1 rounded-lg border border-border p-1"
          >
            {(Object.keys(MODE_LABELS) as PermissionMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={settings.mode === mode}
                title={MODE_LABELS[mode].detail}
                onClick={() => save({ ...settings, mode })}
                className={`rounded-md px-2 py-1.5 text-xs transition-colors duration-150 ${
                  settings.mode === mode
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                {MODE_LABELS[mode].title}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-[11.5px] text-muted-foreground">
            {MODE_LABELS[settings.mode].detail} Deleting always asks.
          </p>
        </SettingsRow>

        <SettingsRow
          label="Commands that run without asking"
          hint="Matched by how a command starts. Deleting and admin commands always ask."
        >
          <div className="flex flex-wrap gap-1.5">
            {settings.commandRules.map((rule) => (
              <Chip
                key={rule}
                label={`Ask again before ${rule}`}
                onRemove={() => void editList('commandRules', 'remove', rule)}
              >
                {rule}
              </Chip>
            ))}
          </div>
          <AddText
            placeholder="npm test"
            label="Add a command"
            onAdd={(rule) => editList('commandRules', 'add', rule)}
          />
        </SettingsRow>

        {settings.fileRules.length ? (
          <SettingsRow label="File changes that run without asking">
            <div className="flex flex-wrap gap-1.5">
              {settings.fileRules.map((rule) => (
                <Chip
                  key={`${rule.op}:${rule.folder}`}
                  label="Ask again"
                  onRemove={() => void editList('fileRules', 'remove', rule)}
                >
                  {OP_LABELS[rule.op] ?? rule.op} · {rule.folder}
                </Chip>
              ))}
            </div>
          </SettingsRow>
        ) : null}
      </div>

      <div className="divide-y divide-border/60">
        <SettingsRow
          label="Run commands in a sandbox"
          hint={sandbox ? sandbox.detail : 'Checking this computer…'}
          controlId="workspace-sandbox"
          inline
        >
          <Switch
            id="workspace-sandbox"
            checked={settings.sandbox && sandbox?.available !== false}
            disabled={sandbox?.available === false}
            onCheckedChange={(on) => save({ ...settings, sandbox: on })}
          />
        </SettingsRow>
        <SettingsRow
          label="Let commands use the internet"
          hint="Off by default. A command that needs it asks first, every time."
          controlId="workspace-network"
          inline
        >
          <Switch
            id="workspace-network"
            checked={settings.networkForCommands}
            onCheckedChange={(on) => save({ ...settings, networkForCommands: on })}
          />
        </SettingsRow>
        <SettingsRow
          label="Never look in"
          hint="Off Grid AI won't open these, even inside a shared folder."
        >
          <div className="flex flex-wrap gap-1.5">
            {settings.blocked.map((folder) => (
              <Chip
                key={folder}
                label={`Allow ${folder}`}
                onRemove={() => void editList('blocked', 'remove', folder)}
              >
                {folder}
              </Chip>
            ))}
          </div>
          <AddText
            placeholder="~/Documents/Taxes"
            label="Add a folder to never look in"
            onAdd={(folder) => editList('blocked', 'add', folder)}
          />
        </SettingsRow>
      </div>
    </div>
  )
}
