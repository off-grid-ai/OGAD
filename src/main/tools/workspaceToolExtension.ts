// Files and terminal as chat tools (core, every desktop platform). The assistant lists, finds,
// searches and reads inside the folders the person granted; writes, file operations and
// commands follow the person's permission mode: run, or ask inline with the exact diff or
// command. Approved changes run through the @offgrid/use engine (the workspace rail), which
// keeps the record, the routine approval queue and Undo. The rules come from @offgrid/workspace.

import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { readFile as fsReadFile } from 'node:fs/promises'
import path from 'node:path'
import {
  READ_ONLY_TOOLS,
  WORKSPACE_TOOL_NAMES,
  WORKSPACE_TOOL_SCHEMAS,
  analyzeCommand,
  checkScope,
  countChanges,
  decideCommand,
  decideFile,
  describeCommand,
  diffLines,
  folderToOffer,
  allowsEverything,
  foldersForChat,
  formatDiff,
  isProtectedWrite,
  isWithin,
  isWorkspaceTool,
  trimOutput,
  workspaceSystemHint,
  type Decision,
  type ManageOperation,
  type TextEdit,
  type WorkspaceSettings
} from '@offgrid/workspace'
import type { ActionRecord, ProposeOutcome, TickOutcome } from '@offgrid/use'
import type { ToolContext, ToolExtension, ToolResult } from '../tools'
import type { WorkspaceAnswer } from '../../shared/workspace-contract'
import {
  addCommandRule,
  addFileRule,
  blockedFolders,
  getWorkspaceSettings,
  chatFolders,
  grantFolder
} from '../workspace/settings'
import {
  CASE_INSENSITIVE,
  findFiles,
  listFolder,
  planManage,
  planWrite,
  readFile,
  resolveReal,
  searchText,
  shown,
  isMissing,
  statOrNull,
  textHash
} from '../workspace/fs-ops'
import { workspaceDataFolder } from '../workspace/changes'
import {
  cancelLaunch,
  forgetLaunch,
  onRunOutput,
  shellName,
  stopRun,
  waitForRun
} from '../workspace/runner'
import { sandboxStatus } from '../workspace/sandbox'
import {
  COMMAND_ACTION,
  FILE_ACTION,
  runIdFromRecord,
  type CommandActionArgs,
  type FileActionArgs
} from '../workspace/rail'

/** The engine port this extension needs. */
export interface WorkspaceActionsPort {
  propose(
    input: unknown,
    meta: { source: 'chat' | 'routine'; sourceRef?: string }
  ): Promise<ProposeOutcome>
  waitForOutcome(actionId: string, timeoutMs: number): Promise<TickOutcome | undefined>
  whenParked(actionId: string): Promise<void>
  kick(): void
}

const MAX_WRITE_CHARS = 2 * 1024 * 1024
const OUTCOME_WAIT_MS = 15 * 60 * 1000
const STOPPED: ToolResult = { text: 'Stopped by the user before this ran.', status: 'failed' }

const nothingAt = (p: string): string =>
  `There is no ${shown(p)} on this computer. Do not guess paths: use one the user gave, or answer without files.`

const NO_FOLDERS =
  'No folders are shared with Off Grid AI yet. Call the tool with the path the user means (for example ~/Downloads); they will be asked to allow it.'

/** Folders granted for this turn only (a chat with no id yet), per turn context. */
const turnGrants = new WeakMap<ToolContext, string[]>()

type Resolved =
  { ok: true; path: string; folder: string } | { ok: false; result: string | ToolResult }

function declined(what: string): ToolResult {
  return { text: `The user declined: ${what}. Do not try another way to do it.`, status: 'failed' }
}

function waitingForApproval(what: string): ToolResult {
  return {
    text: `"${what}" is waiting for the user's approval in Actions > Approvals in Off Grid AI Desktop. Tell them it is waiting there.`,
    status: 'pending'
  }
}

export class WorkspaceToolExtension implements ToolExtension {
  readonly id = 'workspace'
  readonly category = 'tool' as const
  readonly settings = WORKSPACE_TOOL_SCHEMAS.map((s) => ({
    name: s.function.name,
    description: s.function.description
  }))

  constructor(private readonly actions: () => WorkspaceActionsPort) {}

  schemas(): unknown[] {
    return WORKSPACE_TOOL_SCHEMAS as unknown as unknown[]
  }

  canHandle(name: string): boolean {
    return isWorkspaceTool(name)
  }

  isReadOnlyTool(name: string): boolean {
    return isWorkspaceTool(name) && READ_ONLY_TOOLS.has(name)
  }

  systemHint(turn?: { conversationId?: string }): string {
    return workspaceSystemHint(
      chatFolders(turn?.conversationId).map(shown),
      shellName(),
      allowsEverything(getWorkspaceSettings(), turn?.conversationId)
    )
  }

  /** A chat with a shared folder always gets the file tools, whatever routing ranks first. */
  pinnedTools(turn: { conversationId?: string }): readonly string[] {
    return chatFolders(turn.conversationId).length ||
      allowsEverything(getWorkspaceSettings(), turn.conversationId)
      ? WORKSPACE_TOOL_NAMES
      : []
  }

  private folders(settings: WorkspaceSettings, ctx?: ToolContext): string[] {
    const list = foldersForChat(settings, ctx?.conversationId)
    const extra = ctx ? (turnGrants.get(ctx) ?? []) : []
    return [...list, ...extra.filter((f) => !list.includes(f))]
  }

  /** Resolve a path and check it is inside a granted folder; ask for the folder when it is not. */
  private async resolve(
    raw: string | undefined,
    ctx: ToolContext | undefined,
    opts: { write?: boolean; mustExist?: boolean } = {}
  ): Promise<Resolved> {
    let settings = getWorkspaceSettings()
    let folders = this.folders(settings, ctx)
    const base = folders[0] ?? homedir()
    const allowAll = allowsEverything(settings, ctx?.conversationId)
    if (!raw?.trim()) {
      if (!folders.length && allowAll) return { ok: true, path: homedir(), folder: homedir() }
      if (!folders.length) return { ok: false, result: NO_FOLDERS }
      return { ok: true, path: folders[0]!, folder: folders[0]! }
    }
    const real = resolveReal(raw, base)
    const config = (): Parameters<typeof checkScope>[1] => ({
      folders,
      blocked: blockedFolders(settings),
      caseInsensitive: CASE_INSENSITIVE
    })
    let verdict = checkScope(path, config(), real)
    if (!verdict.ok && verdict.reason === 'blocked') {
      return {
        ok: false,
        result: `${shown(real)} is in a folder the user keeps private (Settings > Files and terminal > Never look in). Do not try to reach it another way.`
      }
    }
    // Allow everything: any path but the never-look-in folders, with no folder ask.
    if (!verdict.ok && allowAll) verdict = { ok: true, path: real, folder: path.dirname(real) }
    if (!verdict.ok) {
      if (!ctx?.askUser) {
        return {
          ok: false,
          result: `${shown(real)} is outside the folders Off Grid AI can use. The user can add the folder in Settings > Files and terminal.`
        }
      }
      // Models make up paths. The user is never asked to open a place that is not there.
      if (opts.mustExist && (await isMissing(real))) return { ok: false, result: nothingAt(real) }
      const st = await statOrNull(real)
      const offer = folderToOffer(path, real, homedir(), !!st?.isDirectory(), CASE_INSENSITIVE)
      if (offer === homedir() || path.dirname(offer) === offer) {
        return {
          ok: false,
          result: `Off Grid AI does not take the whole ${offer === homedir() ? 'home folder' : 'disk'}. Ask the user which folder inside it to use.`
        }
      }
      const answer = await ctx.askUser({
        kind: 'folder',
        id: randomUUID(),
        folder: offer,
        shown: shown(offer)
      })
      if (answer.choice === 'deny')
        return { ok: false, result: declined(`access to ${shown(offer)}`) }
      if (answer.choice === 'always' || ctx.conversationId)
        grantFolder(offer, answer.choice === 'always' ? undefined : ctx.conversationId)
      else turnGrants.set(ctx, [...(turnGrants.get(ctx) ?? []), offer])
      settings = getWorkspaceSettings()
      folders = this.folders(settings, ctx)
      verdict = checkScope(path, config(), real)
      if (!verdict.ok)
        return { ok: false, result: `${shown(real)} is still outside the shared folders.` }
    }
    if (
      opts.write &&
      isProtectedWrite(
        path,
        real,
        [workspaceDataFolder(), app.getPath('userData')],
        CASE_INSENSITIVE
      )
    ) {
      return {
        ok: false,
        result: `${shown(real)} is protected (git history, shell start-up files and Off Grid AI's own settings are never changed by the assistant).`
      }
    }
    return { ok: true, path: real, folder: verdict.folder }
  }

  private isBlocked(settings: WorkspaceSettings): (p: string) => boolean {
    const blocked = blockedFolders(settings)
    return (p) => blocked.some((b) => isWithin(path, b, p, CASE_INSENSITIVE))
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx?: ToolContext
  ): Promise<string | ToolResult> {
    // The user pressed Stop: a later call in the same batch does not start.
    if (ctx?.signal?.aborted) return STOPPED
    try {
      switch (name) {
        case 'list_folder':
          return await this.listFolder(args, ctx)
        case 'find_files':
          return await this.findFiles(args, ctx)
        case 'search_text':
          return await this.searchText(args, ctx)
        case 'read_file':
          return await this.readFile(args, ctx)
        case 'write_file':
          return await this.writeFile(args, ctx)
        case 'manage_files':
          return await this.manageFiles(args, ctx)
        case 'run_command':
          return await this.runCommand(args, ctx)
        default:
          return `Error: unknown tool ${name}.`
      }
    } catch (error) {
      return { text: `Error: ${(error as Error).message}`, status: 'failed' }
    }
  }

  private async listFolder(
    args: Record<string, unknown>,
    ctx?: ToolContext
  ): Promise<string | ToolResult> {
    const target = await this.resolve(str(args.path), ctx, { mustExist: true })
    if (!target.ok) return target.result
    const depth = Math.min(3, Math.max(1, Number(args.depth) || 1))
    return listFolder(target.path, depth, this.isBlocked(getWorkspaceSettings()))
  }

  private async roots(
    raw: string | undefined,
    ctx?: ToolContext
  ): Promise<{ roots: string[] } | { result: string | ToolResult }> {
    if (raw?.trim()) {
      const target = await this.resolve(raw, ctx, { mustExist: true })
      return target.ok ? { roots: [target.path] } : { result: target.result }
    }
    const folders = this.folders(getWorkspaceSettings(), ctx)
    return folders.length ? { roots: folders } : { result: NO_FOLDERS }
  }

  private async findFiles(
    args: Record<string, unknown>,
    ctx?: ToolContext
  ): Promise<string | ToolResult> {
    const pattern = str(args.pattern)
    if (!pattern) return 'Error: give a name pattern, e.g. "*.pdf".'
    const r = await this.roots(str(args.path), ctx)
    if ('result' in r) return r.result
    const days = Number(args.modifiedWithinDays)
    return findFiles(
      r.roots,
      pattern,
      Number.isFinite(days) && days > 0 ? days : undefined,
      this.isBlocked(getWorkspaceSettings())
    )
  }

  private async searchText(
    args: Record<string, unknown>,
    ctx?: ToolContext
  ): Promise<string | ToolResult> {
    const query = str(args.query)
    if (!query) return 'Error: give the text to search for.'
    const r = await this.roots(str(args.path), ctx)
    if ('result' in r) return r.result
    return searchText(
      r.roots,
      query,
      { regex: args.regex === true, filePattern: str(args.filePattern) },
      this.isBlocked(getWorkspaceSettings())
    )
  }

  private async readFile(
    args: Record<string, unknown>,
    ctx?: ToolContext
  ): Promise<string | ToolResult> {
    if (!str(args.path)) return 'Error: give the path of the file to read.'
    const target = await this.resolve(str(args.path), ctx, { mustExist: true })
    if (!target.ok) return target.result
    const start = Number(args.startLine)
    const end = Number(args.endLine)
    return readFile(
      target.path,
      Number.isFinite(start) ? start : undefined,
      Number.isFinite(end) ? end : undefined
    )
  }

  private async writeFile(
    args: Record<string, unknown>,
    ctx?: ToolContext
  ): Promise<string | ToolResult> {
    if (!str(args.path)) return 'Error: give the path of the file to write.'
    const target = await this.resolve(str(args.path), ctx, { write: true })
    if (!target.ok) return target.result
    const content = typeof args.content === 'string' ? args.content : undefined
    if (content && content.length > MAX_WRITE_CHARS)
      return 'Error: that is too much text for one write. Write the file in parts with edits.'
    const edits = Array.isArray(args.edits) ? (args.edits as unknown[]).flatMap(toEdit) : undefined
    const plan = await planWrite(target.path, content, edits)
    if ('error' in plan) return { text: `Error: ${plan.error}`, status: 'failed' }
    if (plan.before === plan.after && !plan.created)
      return `${shown(plan.file)} already has that content. Nothing changed.`
    const lines = diffLines(plan.before, plan.after)
    const { added, removed } = countChanges(lines)
    const diff = formatDiff(lines)
    const settings = getWorkspaceSettings()
    const decision = decideFile('write', [plan.file], {
      mode: settings.mode,
      rules: settings.fileRules,
      within: (f, p) => isWithin(path, f, p, CASE_INSENSITIVE),
      allowAll: allowsEverything(settings, ctx?.conversationId)
    })
    const verb = plan.created ? 'Create' : 'Edit'
    const intent = `${verb} ${shown(plan.file)}`
    const gate = await this.gate(decision, ctx, () =>
      ctx!.askUser!({
        kind: 'write',
        id: randomUUID(),
        shown: shown(plan.file),
        created: plan.created,
        diff,
        added,
        removed
      })
    )
    if (gate === 'deny') return declined(intent)
    // The card may have waited a while: a file changed meanwhile is not overwritten with an
    // edit worked out from the old text.
    if (
      decision.kind === 'ask' &&
      (await fileText(plan.file)) !== (plan.created ? null : plan.before)
    )
      return {
        text: `${shown(plan.file)} changed while the question was open, so nothing was written. Read it again and redo the edit.`,
        status: 'failed'
      }
    if (gate === 'always') addFileRule({ op: 'write', folder: target.folder })
    // Stop may have come while the file was read again.
    if (ctx?.signal?.aborted) return STOPPED
    const outcome = await this.propose(
      FILE_ACTION,
      intent,
      {
        op: 'write',
        file: plan.file,
        after: plan.after,
        created: plan.created,
        expected: textHash(plan.created ? null : plan.before)
      } satisfies FileActionArgs,
      ctx,
      gate === 'park'
    )
    if ('result' in outcome) return outcome.result
    const head = `${plan.created ? 'Created' : 'Edited'} ${shown(plan.file)} (+${added} −${removed})`
    return [head, outcome.record.effectId ? `Change: ${outcome.record.effectId}` : '', diff]
      .filter(Boolean)
      .join('\n')
  }

  private async manageFiles(
    args: Record<string, unknown>,
    ctx?: ToolContext
  ): Promise<string | ToolResult> {
    const operation = str(args.operation) as ManageOperation | undefined
    if (!operation || !['copy', 'move', 'rename', 'mkdir', 'trash'].includes(operation)) {
      return 'Error: operation is one of copy, move, rename, mkdir, trash.'
    }
    const rawPaths = Array.isArray(args.paths)
      ? (args.paths as unknown[]).filter((p): p is string => typeof p === 'string' && !!p.trim())
      : []
    if (!rawPaths.length) return 'Error: give the paths to act on.'
    const changesSources = operation !== 'copy'
    const sources: string[] = []
    for (const raw of rawPaths) {
      const r = await this.resolve(raw, ctx, { write: changesSources })
      if (!r.ok) return r.result
      sources.push(r.path)
    }
    let destination: string | undefined
    let destFolder: string | undefined
    if (operation === 'copy' || operation === 'move') {
      const d = await this.resolve(str(args.destination), ctx, { write: true })
      if (!d.ok) return d.result
      destination = d.path
      destFolder = d.folder
    }
    const plan = await planManage(
      operation,
      sources,
      destination,
      str(args.newName),
      blockedFolders(getWorkspaceSettings())
    )
    if ('error' in plan) return { text: `Error: ${plan.error}`, status: 'failed' }
    const count = plan.items.length
    const things =
      count === 1
        ? shown(plan.items[0]!.from)
        : `${count} ${sources.every((s) => path.extname(s)) ? 'files' : 'items'}`
    const title =
      operation === 'copy'
        ? `Copy ${things} into ${shown(destination!)}`
        : operation === 'move'
          ? `Move ${things} into ${shown(destination!)}`
          : operation === 'rename'
            ? `Rename ${shown(plan.items[0]!.from)} to ${path.basename(plan.items[0]!.to!)}`
            : operation === 'mkdir'
              ? `Make ${count === 1 ? `the folder ${shown(plan.items[0]!.from)}` : `${count} folders`}`
              : `Send ${things} to the Trash`
    const reassurance =
      operation === 'copy'
        ? 'Nothing is moved or deleted. The originals stay where they are.'
        : operation === 'move'
          ? 'Nothing is deleted or overwritten. Undo moves them back.'
          : operation === 'rename'
            ? 'Only the name changes.'
            : operation === 'mkdir'
              ? 'Nothing else changes.'
              : 'Nothing is deleted for good. Restore them from the Trash.'
    const settings = getWorkspaceSettings()
    const fileOp = operation === 'rename' ? 'move' : operation
    const targets = plan.items.map((i) => i.to ?? i.from)
    const decision = decideFile(fileOp, targets, {
      mode: settings.mode,
      rules: settings.fileRules,
      within: (f, p) => isWithin(path, f, p, CASE_INSENSITIVE),
      allowAll: allowsEverything(settings, ctx?.conversationId)
    })
    const ruleFolder =
      destFolder ??
      this.folders(settings, ctx).find((f) =>
        targets.every((t) => isWithin(path, f, t, CASE_INSENSITIVE))
      )
    const offerAlways =
      ruleFolder && operation !== 'trash'
        ? {
            label: `Always allow ${operation === 'mkdir' ? 'new folders' : operation === 'rename' ? 'renames' : `${operation === 'copy' ? 'copies' : 'moves'}`} in ${path.basename(ruleFolder)}`,
            folder: ruleFolder
          }
        : null
    const gate = await this.gate(decision, ctx, () =>
      ctx!.askUser!({
        kind: 'manage',
        id: randomUUID(),
        operation,
        title,
        reassurance,
        items: plan.items.map((i) => shown(i.from)),
        offerAlways
      })
    )
    if (gate === 'deny') return declined(title)
    if (gate === 'always' && offerAlways) addFileRule({ op: fileOp, folder: offerAlways.folder })
    if (ctx?.signal?.aborted) return STOPPED
    const outcome = await this.propose(
      FILE_ACTION,
      title,
      {
        op: operation,
        items: plan.items,
        ...(destination ? { destination } : {})
      } satisfies FileActionArgs,
      ctx,
      gate === 'park'
    )
    if ('result' in outcome) return outcome.result
    const done = title
      .replace(/^Copy/, 'Copied')
      .replace(/^Move/, 'Moved')
      .replace(/^Rename/, 'Renamed')
      .replace(/^Make/, 'Made')
      .replace(/^Send/, 'Sent')
    const list = plan.items
      .slice(0, 50)
      .map((i) => (i.to ? `${shown(i.from)} -> ${shown(i.to)}` : shown(i.from)))
    return [
      done,
      outcome.record.effectId ? `Change: ${outcome.record.effectId}` : '',
      ...list,
      count > 50 ? `… ${count - 50} more` : ''
    ]
      .filter(Boolean)
      .join('\n')
  }

  private async runCommand(
    args: Record<string, unknown>,
    ctx?: ToolContext
  ): Promise<string | ToolResult> {
    const requested = str(args.command)
    if (!requested) return 'Error: give the command to run.'
    let command: string = requested
    const where = await this.resolve(str(args.path), ctx)
    if (!where.ok) return where.result
    const cwdStat = await statOrNull(where.path)
    const cwd = cwdStat?.isDirectory() ? where.path : path.dirname(where.path)
    const settings = getWorkspaceSettings()
    const folders = this.folders(settings, ctx)
    const status = await sandboxStatus()
    // Allow everything: no sandbox and the network on, as if the user ran it themself.
    const allowAll = allowsEverything(settings, ctx?.conversationId)
    const sandboxed = settings.sandbox && status.available && !allowAll
    let analysis = analyzeCommand(command)
    if (analysis.interactive) {
      return {
        text: `This command needs a person at the keyboard (a password, an editor or a prompt). Tell the user to run it in their own terminal: ${command}`,
        status: 'failed'
      }
    }
    const inScope = (a: typeof analysis): boolean =>
      a.pathArgs.every((p) => {
        const v = checkScope(
          path,
          { folders, blocked: blockedFolders(settings), caseInsensitive: CASE_INSENSITIVE },
          resolveReal(p, cwd)
        )
        return v.ok
      })
    const decision = decideCommand(analysis, {
      mode: settings.mode,
      rules: settings.commandRules,
      sandboxed,
      networkAllowed: settings.networkForCommands,
      pathsInScope: inScope(analysis),
      allowAll
    })
    let answer: WorkspaceAnswer | null = null
    const gate = await this.gate(decision, ctx, async () => {
      answer = await ctx!.askUser!({
        kind: 'command',
        id: randomUUID(),
        command,
        shown: shown(cwd),
        description: describeCommand(analysis),
        reasons: decision.kind === 'ask' ? decision.reasons : [],
        offerRule: decision.kind === 'ask' ? decision.offerRule : null,
        network: analysis.network
      })
      return answer
    })
    if (gate === 'deny') return declined(`running ${command}`)
    const edited = (answer as WorkspaceAnswer | null)?.command
    const changed = !!edited && edited !== command
    if (changed) {
      command = edited
      analysis = analyzeCommand(command)
    }
    // The rule offered was worked out for the command as asked: an edited command saves none.
    if (gate === 'always' && !changed && decision.kind === 'ask' && decision.offerRule)
      addCommandRule(decision.offerRule)
    // An approved command that needs the network gets it for this run.
    const network =
      allowAll || settings.networkForCommands || (analysis.network && gate !== 'run-free')
    if (ctx?.signal?.aborted) return STOPPED
    // Stop during the launch itself (the shell's environment is still being read) cancels it.
    const launchKey = randomUUID()
    const cancel = (): void => cancelLaunch(launchKey)
    ctx?.signal?.addEventListener('abort', cancel, { once: true })
    const outcome = await this.propose(
      COMMAND_ACTION,
      `Run ${command}`,
      {
        command,
        cwd,
        folders,
        network,
        sandbox: settings.sandbox && !allowAll,
        launchKey
      } satisfies CommandActionArgs,
      ctx,
      gate === 'park'
    ).finally(() => {
      ctx?.signal?.removeEventListener('abort', cancel)
      forgetLaunch(launchKey)
    })
    if ('result' in outcome) return outcome.result
    const runId = runIdFromRecord(outcome.record)
    const finished = runId ? waitForRun(runId) : undefined
    if (!runId || finished === undefined)
      return { text: 'Error: the command did not start.', status: 'failed' }
    ctx?.onLiveOutput?.({ kind: 'run_started', runId, command, shown: shown(cwd), sandboxed })
    const off = onRunOutput(runId, (chunk) =>
      ctx?.onLiveOutput?.({ kind: 'run_output', runId, chunk })
    )
    const onAbort = (): void => void stopRun(runId)
    // Stopped while the command was starting: the listener below would never fire.
    if (ctx?.signal?.aborted) onAbort()
    else ctx?.signal?.addEventListener('abort', onAbort, { once: true })
    const result = await finished
    off()
    ctx?.signal?.removeEventListener('abort', onAbort)
    ctx?.onLiveOutput?.({
      kind: 'run_ended',
      runId,
      exitCode: result.exitCode,
      stopped: result.stopped
    })
    const exit = result.neededInput
      ? 'needs input'
      : result.stopped
        ? 'stopped'
        : String(result.exitCode ?? -1)
    const seconds = Math.round(result.durationMs / 100) / 10
    const lines = [
      `$ ${command}`,
      `Folder: ${shown(cwd)}${result.sandboxed ? '' : ' (no sandbox)'} · ${seconds}s`,
      `Exit: ${exit}`,
      trimOutput(result.output) || '(no output)'
    ]
    if (result.neededInput) {
      lines.push(
        `It stopped at a prompt that needs the user. Tell them to run it in their own terminal: ${command}`
      )
    }
    const failed = result.neededInput || result.stopped || result.exitCode !== 0
    return { text: lines.filter(Boolean).join('\n'), status: failed ? 'failed' : 'completed' }
  }

  /**
   * Run the policy decision. 'run-free': no question needed. 'run' / 'always': the person said
   * yes. 'deny': they said no. 'park': nobody is watching, so the engine queues it for approval.
   */
  private async gate(
    decision: Decision,
    ctx: ToolContext | undefined,
    ask: () => Promise<WorkspaceAnswer>
  ): Promise<'run-free' | 'run' | 'always' | 'deny' | 'park'> {
    if (ctx?.signal?.aborted) return 'deny'
    if (ctx?.actionSource === 'routine') return 'park'
    if (decision.kind === 'run') return 'run-free'
    if (!ctx?.askUser) return 'park'
    const answer = await ask()
    // Stop while the question was open: nothing runs, whatever was answered.
    if (answer.choice === 'deny' || ctx.signal?.aborted) return 'deny'
    return answer.choice === 'always' ? 'always' : 'run'
  }

  /** Hand an approved change to the engine and wait for its outcome. */
  private async propose(
    type: typeof FILE_ACTION | typeof COMMAND_ACTION,
    intent: string,
    args: FileActionArgs | CommandActionArgs,
    ctx: ToolContext | undefined,
    park: boolean
  ): Promise<{ record: ActionRecord } | { result: string | ToolResult }> {
    const actions = this.actions()
    const proposed = await actions.propose(
      // A queued change must wait for a person: irreversible is the risk that always gates.
      { type, intent, args, risk: park ? 'irreversible' : 'mutate' },
      {
        source: park ? 'routine' : 'chat',
        ...(ctx?.conversationId ? { sourceRef: ctx.conversationId } : {})
      }
    )
    if (!proposed.accepted)
      return {
        result: { text: `Error: the change was refused: ${proposed.reason}`, status: 'failed' }
      }
    actions.kick()
    const raced = await Promise.race([
      actions
        .waitForOutcome(proposed.id, OUTCOME_WAIT_MS)
        .then((outcome) => ({ kind: 'outcome' as const, outcome })),
      actions.whenParked(proposed.id).then(() => ({ kind: 'parked' as const }))
    ])
    if (raced.kind === 'parked') return { result: waitingForApproval(intent) }
    const outcome = raced.outcome
    if (!outcome) return { result: { text: `"${intent}" is still running.`, status: 'pending' } }
    if (outcome.outcome === 'done') return { record: outcome.record }
    if (outcome.outcome === 'rejected') return { result: declined(intent) }
    if (outcome.outcome === 'poisoned')
      return { result: { text: `Error: ${outcome.error}`, status: 'failed' } }
    const detail = outcome.record.attemptLog.at(-1)?.detail
    return { result: { text: `Error: ${detail ?? 'it did not finish'}.`, status: 'failed' } }
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function toEdit(value: unknown): TextEdit[] {
  if (!value || typeof value !== 'object') return []
  const v = value as { oldText?: unknown; newText?: unknown; replaceAll?: unknown }
  return typeof v.oldText === 'string' && typeof v.newText === 'string'
    ? [
        {
          oldText: v.oldText,
          newText: v.newText,
          ...(v.replaceAll === true ? { replaceAll: true } : {})
        }
      ]
    : []
}

/** Register files and terminal into the chat tool loop. */
export function registerWorkspaceTools(
  register: (ext: ToolExtension) => void,
  actions: () => WorkspaceActionsPort
): void {
  register(new WorkspaceToolExtension(actions))
}

/** The file's text now, or null when it does not exist. */
async function fileText(file: string): Promise<string | null> {
  try {
    return await fsReadFile(file, 'utf8')
  } catch {
    return null
  }
}
