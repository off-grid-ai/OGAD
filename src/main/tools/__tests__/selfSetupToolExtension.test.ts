import { describe, expect, it } from 'vitest'
import { createSelfSetupToolExtension, type SelfSetupPorts } from '../selfSetupToolExtension'
import type { WorkspaceAnswer, WorkspaceAsk } from '../../../shared/workspace-contract'

/** A connector and skill store with the same contract as mcp.ts and skills.ts, in memory. */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- a test fixture's shape is its use
function store(opts: { connects?: boolean } = {}) {
  const connectors: { id: number; name: string; url: string | null; command: string | null; args?: string[] }[] = []
  const skills: { name: string; description: string; instructions: string }[] = []
  const changed: number[] = []
  let next = 1
  const ports: SelfSetupPorts = {
    connectors: () => connectors,
    addConnector: (c) => {
      const id = next++
      connectors.push({ id, name: c.name, url: c.url ?? null, command: c.command ?? null, args: c.args })
      return id
    },
    removeConnector: (id) => {
      const i = connectors.findIndex((c) => c.id === id)
      if (i >= 0) connectors.splice(i, 1)
    },
    testConnector: async () =>
      opts.connects === false
        ? { ok: false, tools: [], error: 'sign-in cancelled' }
        : { ok: true, tools: [{ name: 'list_issues' }, { name: 'create_issue' }] },
    connectorsChanged: (id) => void changed.push(id),
    skills: () => skills,
    saveSkill: (s) => {
      const i = skills.findIndex((k) => k.name.toLowerCase() === (s.originalName ?? s.name).toLowerCase())
      if (i >= 0) skills.splice(i, 1)
      skills.push({ name: s.name, description: s.description, instructions: s.instructions })
    },
    deleteSkill: (name) => {
      const i = skills.findIndex((k) => k.name === name)
      if (i < 0) return false
      skills.splice(i, 1)
      return true
    }
  }
  return { ports, connectors, skills, changed }
}

/** A person at the chat who answers every card the same way, and the cards they saw. */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- a test fixture's shape is its use
function person(choice: WorkspaceAnswer['choice']) {
  const seen: WorkspaceAsk[] = []
  return {
    seen,
    askUser: async (ask: WorkspaceAsk): Promise<WorkspaceAnswer> => {
      seen.push(ask)
      return { choice }
    }
  }
}

describe('self setup: the assistant changes Off Grid AI only after a yes', () => {
  it('adds a connector the person approved, connects it, and says what it offers', async () => {
    const s = store()
    const p = person('run')
    const ext = createSelfSetupToolExtension(s.ports)
    const out = await ext.execute('add_connector', { name: 'GitHub', url: 'https://api.githubcopilot.com/mcp/' }, { askUser: p.askUser })
    expect(p.seen[0]).toMatchObject({ kind: 'setup', title: 'Add the GitHub connector' })
    expect(s.connectors).toEqual([expect.objectContaining({ name: 'GitHub', url: 'https://api.githubcopilot.com/mcp/' })])
    expect(s.changed).toEqual([1, 1])
    expect(out).toMatch(/Added GitHub\. It offers 2 tools/)
  })

  it('starts a program connector on Desktop, and says so when it does not connect', async () => {
    const s = store({ connects: false })
    const out = await createSelfSetupToolExtension(s.ports).execute(
      'add_connector',
      { name: 'Files', command: 'npx', args: ['-y', 'server-files'] },
      { askUser: person('run').askUser }
    )
    expect(s.connectors[0]).toMatchObject({ command: 'npx', args: ['-y', 'server-files'], url: null })
    expect(out).toMatch(/did not connect: sign-in cancelled/)
  })

  it('says it got no answer when the server gives no reason', async () => {
    const s = store()
    s.ports.testConnector = async () => ({ ok: false, tools: [] })
    const out = await createSelfSetupToolExtension(s.ports).execute('add_connector', { name: 'A', url: 'https://a.dev' }, { askUser: person('run').askUser })
    expect(out).toMatch(/did not connect: no answer\./)
  })

  it('says one tool, not one tools', async () => {
    const s = store()
    s.ports.testConnector = async () => ({ ok: true, tools: [{ name: 'only' }] })
    const out = await createSelfSetupToolExtension(s.ports).execute('add_connector', { name: 'A', url: 'https://a.dev' }, { askUser: person('run').askUser })
    expect(out).toMatch(/offers 1 tool;/)
  })

  it('changes nothing when the person says no', async () => {
    const s = store()
    const out = await createSelfSetupToolExtension(s.ports).execute('add_connector', { name: 'GitHub', url: 'https://x.dev' }, { askUser: person('deny').askUser })
    expect(s.connectors).toEqual([])
    expect(out).toMatch(/said no/)
  })

  it('changes nothing with nobody watching: a routine or a phone', async () => {
    const s = store()
    const ext = createSelfSetupToolExtension(s.ports)
    const out = await ext.execute('save_skill', { name: 'Review', description: 'd', instructions: 'i' }, {})
    const none = await ext.execute('save_skill', { name: 'Review', description: 'd', instructions: 'i' })
    expect(s.skills).toEqual([])
    expect(out).toMatch(/approve them in an open chat/)
    expect(none).toBe(out)
  })

  it('never asks about a change the rules refuse', async () => {
    const s = store()
    const p = person('run')
    const out = await createSelfSetupToolExtension(s.ports).execute('add_connector', { name: 'A', url: 'https://a.dev/?api_key=1' }, { askUser: p.askUser })
    expect(p.seen).toEqual([])
    expect(out).toMatch(/never set from chat/)
  })

  it('removes a connector by name, whatever its case', async () => {
    const s = store()
    s.ports.addConnector({ name: 'GitHub', transport: 'http', url: 'https://g.dev' })
    const out = await createSelfSetupToolExtension(s.ports).execute('remove_connector', { name: 'github' }, { askUser: person('run').askUser })
    expect(s.connectors).toEqual([])
    expect(s.changed).toEqual([1])
    expect(out).toBe('Removed GitHub.')
  })

  it('reports a connector gone between the card and the yes', async () => {
    const s = store()
    s.ports.addConnector({ name: 'GitHub', transport: 'http', url: 'https://g.dev' })
    const ext = createSelfSetupToolExtension(s.ports)
    const out = await ext.execute('remove_connector', { name: 'GitHub' }, {
      askUser: async () => {
        s.connectors.length = 0
        return { choice: 'run' }
      }
    })
    expect(out).toBe('No connector named GitHub.')
  })

  it('adds, updates and removes a skill', async () => {
    const s = store()
    const ext = createSelfSetupToolExtension(s.ports)
    const yes = { askUser: person('run').askUser }
    expect(await ext.execute('save_skill', { name: 'Review', description: 'Review a diff', instructions: 'Read it.' }, yes)).toBe('Added the Review skill. Use it with /Review.')
    expect(await ext.execute('save_skill', { name: 'review', description: 'Review a PR', instructions: 'Read it twice.' }, yes)).toBe('Updated the review skill. Use it with /review.')
    expect(s.skills).toEqual([{ name: 'review', description: 'Review a PR', instructions: 'Read it twice.' }])
    expect(await ext.execute('remove_skill', { name: 'REVIEW' }, yes)).toBe('Removed the review skill.')
    expect(s.skills).toEqual([])
  })

  it('reports a skill gone between the card and the yes', async () => {
    const s = store()
    s.skills.push({ name: 'Review', description: 'd', instructions: 'i' })
    const out = await createSelfSetupToolExtension(s.ports).execute('remove_skill', { name: 'Review' }, {
      askUser: async () => {
        s.skills.length = 0
        return { choice: 'run' }
      }
    })
    expect(out).toBe('No skill named Review.')
  })

  it('lists what is set up, and only the list is read-only', async () => {
    const s = store()
    const ext = createSelfSetupToolExtension(s.ports)
    expect(await ext.execute('list_setup', {})).toBe('Connectors:\n- none\nSkills:\n- none')
    s.ports.addConnector({ name: 'GitHub', transport: 'http', url: 'https://g.dev' })
    s.ports.addConnector({ name: 'Files', transport: 'stdio', command: 'npx' })
    s.ports.addConnector({ name: 'Empty', transport: 'stdio' })
    s.skills.push({ name: 'Review', description: 'Review a diff', instructions: 'i' })
    expect(await ext.execute('list_setup', {})).toBe(
      'Connectors:\n- GitHub: https://g.dev\n- Files: npx\n- Empty: \nSkills:\n- /Review: Review a diff'
    )
    expect(ext.isReadOnlyTool?.('list_setup')).toBe(true)
    expect(ext.isReadOnlyTool?.('add_connector')).toBe(false)
    expect(ext.isReadOnlyTool?.('read_file')).toBe(false)
    expect(ext.canHandle('save_skill')).toBe(true)
    expect(ext.canHandle('run_command')).toBe(false)
    expect((ext.schemas() as { function: { name: string } }[]).map((t) => t.function.name)).toContain('save_skill')
    expect(ext.systemHint?.()).toMatch(/Never ask for keys or passwords/)
  })
})
