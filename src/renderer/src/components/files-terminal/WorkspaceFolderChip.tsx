// The composer's folder chip: which folders the assistant can use in this chat, at a glance, and
// one click to add or remove one or change when it asks. Folders shared with every chat show too.

import {
  Check,
  FolderSimple,
  FolderSimplePlus,
  GearSix,
  ShieldWarning,
  X
} from '@phosphor-icons/react'
import type { PermissionMode } from '@offgrid/workspace'
import { MODE_LABELS, useWorkspaceSettings } from '../../lib/workspace-settings'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'

function baseName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? folder
}

export function WorkspaceFolderChip({
  conversationId,
  onOpenSettings
}: Readonly<{
  conversationId?: string | null
  onOpenSettings: () => void
}>): React.JSX.Element | null {
  const [settings] = useWorkspaceSettings()
  if (!settings || !window.api.workspace) return null
  const own = conversationId ? (settings.chatFolders[conversationId] ?? []) : []
  const all = [...settings.folders, ...own.filter((f) => !settings.folders.includes(f))]
  const label =
    all.length === 0
      ? 'Folders'
      : all.length === 1
        ? baseName(all[0]!)
        : `${baseName(all[0]!)} +${all.length - 1}`
  const api = window.api.workspace
  const setMode = (mode: PermissionMode): void => void api.setSettings({ ...settings, mode })
  // Allow everything is per chat, so one risky chat never loosens the others.
  const allowAll = !!conversationId && settings.allowAllChats.includes(conversationId)
  const toggleAllowAll = (): void => {
    if (!conversationId) return
    const allowAllChats = allowAll
      ? settings.allowAllChats.filter((id) => id !== conversationId)
      : [...settings.allowAllChats, conversationId]
    void api.setSettings({ ...settings, allowAllChats })
  }
  const Icon = allowAll ? ShieldWarning : FolderSimple
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={
            allowAll
              ? 'Allow everything is on in this chat: nothing asks'
              : all.length
                ? `Folders Off Grid AI can use: ${all.map(baseName).join(', ')}`
                : 'Share a folder with Off Grid AI'
          }
          title={allowAll ? 'Allow everything is on: nothing asks in this chat' : undefined}
          className={`h-8 max-w-[12rem] gap-1.5 rounded-full transition-colors ${allowAll ? 'border-destructive/70 bg-destructive/10 text-destructive' : all.length ? 'border-primary/60 text-primary' : 'text-muted-foreground'}`}
        >
          <Icon className="size-3.5 shrink-0" />
          <span className="truncate">{allowAll ? 'Allow everything' : label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
          Folders it can use
        </DropdownMenuLabel>
        {all.length === 0 ? (
          <p className="px-2 pb-2 text-xs text-muted-foreground">
            None yet. Add one, or just ask: it asks before opening a folder.
          </p>
        ) : (
          all.map((folder) => {
            const everyChat = settings.folders.includes(folder)
            return (
              <div
                key={folder}
                className="group flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent"
              >
                <FolderSimple className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{baseName(folder)}</span>
                  <span className="block truncate font-mono text-[10px] text-muted-foreground">
                    {everyChat ? 'Every chat' : 'This chat'} · {folder}
                  </span>
                </span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Stop sharing ${baseName(folder)}`}
                  title="Stop sharing"
                  className="opacity-60 group-hover:opacity-100"
                  onClick={() =>
                    void api.revokeFolder(
                      folder,
                      everyChat ? undefined : (conversationId ?? undefined)
                    )
                  }
                >
                  <X className="size-3" />
                </Button>
              </div>
            )
          })
        )}
        <DropdownMenuItem onSelect={() => void api.addFolder(conversationId ?? undefined)}>
          <FolderSimplePlus /> {conversationId ? 'Add a folder for this chat' : 'Add a folder'}
        </DropdownMenuItem>
        {conversationId ? (
          <DropdownMenuItem onSelect={() => void api.addFolder(undefined)}>
            <FolderSimplePlus /> Add a folder for every chat
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
          Before changes
        </DropdownMenuLabel>
        {(Object.keys(MODE_LABELS) as PermissionMode[]).map((mode) => (
          <DropdownMenuItem key={mode} onSelect={() => setMode(mode)} className="items-start">
            <Check className={`mt-0.5 ${settings.mode === mode ? 'text-primary' : 'invisible'}`} />
            <span className="min-w-0">
              <span className="block">{MODE_LABELS[mode].title}</span>
              <span className="block text-xs text-muted-foreground">
                {MODE_LABELS[mode].detail}
              </span>
            </span>
          </DropdownMenuItem>
        ))}
        {conversationId ? (
          <DropdownMenuItem
            onSelect={toggleAllowAll}
            className={`items-start ${allowAll ? 'text-destructive focus:text-destructive' : ''}`}
          >
            <Check className={`mt-0.5 ${allowAll ? 'text-destructive' : 'invisible'}`} />
            <span className="min-w-0">
              <span className="block">Allow everything in this chat</span>
              <span className="block text-xs text-muted-foreground">
                Nothing asks. Any folder, deletes, and commands without the sandbox, online.
              </span>
            </span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onOpenSettings}>
          <GearSix /> Files and terminal settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
