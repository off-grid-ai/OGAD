// The assistant sets Off Grid AI up for the person: adds and removes connectors (MCP servers) and
// skills from chat. Every change shows a card and waits for a yes; with nobody watching (a routine,
// a phone, a headless call) nothing changes. The rules and the card's words live in
// @offgrid/self-setup, shared with the phone.

import { randomUUID } from 'node:crypto'
import {
  checkSetupChange,
  describeSetupChange,
  isSelfSetupTool,
  READ_ONLY_SETUP_TOOLS,
  selfSetupToolSchemas,
  type SetupChange
} from '@offgrid/self-setup'
import type { ToolContext, ToolExtension } from '../tools'

/** What this extension changes, injected so tests run against a real store without Electron. */
export interface SelfSetupPorts {
  connectors(): { id: number; name: string; url: string | null; command: string | null }[]
  addConnector(c: { name: string; transport: 'http' | 'stdio'; url?: string; command?: string; args?: string[] }): number
  removeConnector(id: number): void
  /** Connect once: opens the browser when the server needs a sign-in. */
  testConnector(id: number): Promise<{ ok: boolean; tools: { name: string }[]; error?: string }>
  connectorsChanged(id: number): void
  skills(): { name: string; description: string }[]
  saveSkill(s: { name: string; description: string; instructions: string; originalName?: string }): unknown
  deleteSkill(name: string): boolean
}

const OPTIONS = { commands: true, skills: true }

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

export function createSelfSetupToolExtension(ports: SelfSetupPorts): ToolExtension {
  const connectorNamed = (name: string): ReturnType<SelfSetupPorts['connectors']>[number] | undefined => ports.connectors().find((c) => same(c.name, name))
  const skillNamed = (name: string): ReturnType<SelfSetupPorts['skills']>[number] | undefined => ports.skills().find((s) => same(s.name, name))

  async function apply(change: SetupChange): Promise<string> {
    switch (change.kind) {
      case 'add_connector': {
        const id = ports.addConnector(
          'url' in change
            ? { name: change.name, transport: 'http', url: change.url }
            : { name: change.name, transport: 'stdio', command: change.command, args: change.args }
        )
        ports.connectorsChanged(id)
        const tested = await ports.testConnector(id)
        ports.connectorsChanged(id)
        return tested.ok
          ? `Added ${change.name}. It offers ${tested.tools.length} tool${tested.tools.length === 1 ? '' : 's'}; turn on Connectors in chat to use them.`
          : `Added ${change.name}, but it did not connect: ${tested.error ?? 'no answer'}. The person can sign in or fix it in Settings › Connectors.`
      }
      case 'remove_connector': {
        const found = connectorNamed(change.name)
        if (!found) return `No connector named ${change.name}.`
        ports.removeConnector(found.id)
        ports.connectorsChanged(found.id)
        return `Removed ${found.name}.`
      }
      case 'save_skill': {
        const before = skillNamed(change.name)
        ports.saveSkill({
          name: change.name,
          description: change.description,
          instructions: change.instructions,
          ...(before ? { originalName: before.name } : {})
        })
        return `${before ? 'Updated' : 'Added'} the ${change.name} skill. Use it with /${change.name}.`
      }
      case 'remove_skill': {
        const found = skillNamed(change.name)
        if (!found || !ports.deleteSkill(found.name)) return `No skill named ${change.name}.`
        return `Removed the ${found.name} skill.`
      }
    }
  }

  return {
    id: 'self-setup',
    category: 'tool',
    settings: [
      { name: 'self_setup', description: 'Add connectors and skills from chat, after you approve each change' }
    ],
    schemas: () => selfSetupToolSchemas(OPTIONS),
    canHandle: isSelfSetupTool,
    isReadOnlyTool: (name) => isSelfSetupTool(name) && READ_ONLY_SETUP_TOOLS.has(name),
    systemHint: () =>
      'You can set Off Grid AI up: list_setup shows its connectors and skills; add_connector, remove_connector, save_skill and remove_skill change them after the person approves a card. Never ask for keys or passwords in chat: sign-ins open in the browser, and keys go in Settings.',
    async execute(name: string, args: Record<string, unknown>, context?: ToolContext): Promise<string> {
      if (name === 'list_setup') {
        const connectors = ports.connectors().map((c) => `- ${c.name}: ${c.url ?? c.command ?? ''}`)
        const skills = ports.skills().map((s) => `- /${s.name}: ${s.description}`)
        return `Connectors:\n${connectors.join('\n') || '- none'}\nSkills:\n${skills.join('\n') || '- none'}`
      }
      const checked = checkSetupChange(name, args, OPTIONS, {
        connector: (n) => !!connectorNamed(n),
        skill: (n) => !!skillNamed(n)
      })
      if (!checked.ok) return checked.error
      if (!context?.askUser) {
        return 'Changes to Off Grid AI need the person to approve them in an open chat. Tell them what to change in Settings instead.'
      }
      const answer = await context.askUser({ kind: 'setup', id: randomUUID(), ...describeSetupChange(checked.value) })
      if (answer.choice === 'deny') return 'The person said no. Nothing changed.'
      return apply(checked.value)
    }
  }
}
