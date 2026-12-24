import { MCP_OAUTH_REDIRECT_PORT } from '../../../shared/mcp-oauth-callback'

// Curated connector catalog — the "just hit Connect" gallery, tuned for tech
// knowledge workers (software engineering, design, product). Most major tools now
// ship HOSTED remote MCP endpoints with OAuth, so an entry is mostly a URL + auth
// type; a few are local (stdio) servers that need a token. Endpoints are
// best-known as of June 2026 and each stays editable after adding — this is a
// plain data file, trivial to correct/extend.
//
// auth:  'oauth' — hosted MCP runs OAuth in the browser on connect (no secret to paste)
//        'token' — local stdio server; we ask for the listed secrets → Keychain
//        'none'  — open endpoint, just connect
// ready: false = endpoint/flow still being verified (shown as "preview")

interface CatalogSecret {
  key: string
  label: string
  placeholder?: string
}

export type CatalogCategory =
  | 'Communication'
  | 'Docs & Knowledge'
  | 'Project & Issues'
  | 'Engineering'
  | 'Design'
  | 'Product & Analytics'
  | 'CRM & Sales'
  | 'Files & Storage'
  | 'Automation'

/** What a connector does, in plain words, for its details panel. */
export interface ConnectorAboutInfo {
  what: string
  /** Things you can get done with it. */
  can: string[]
  /** Messages to try in chat. */
  ask: string[]
  signIn: string
  cost: string
  /** What leaves this device when the connector is used. */
  sent: string
  privacyUrl: string
}

export interface CatalogEntry {
  id: string
  name: string
  blurb: string
  category: CatalogCategory
  color: string
  letter: string
  transport: 'http' | 'stdio'
  url?: string
  command?: string
  args?: string[]
  auth: 'oauth' | 'token' | 'none'
  secrets?: CatalogSecret[]
  docsUrl?: string
  ready: boolean
  /** 'byo' = the user must supply their OWN OAuth client (client_id/secret) before
   *  connecting — nothing is bundled. A registered setup slot renders the form. */
  oauthClient?: 'byo'
  /**
   * A service that registers no apps on its own (Slack): the steps to make your own, shown in order
   * above its Client ID and secret. `{redirect}` marks the step that shows this computer's sign-in
   * address with a copy button.
   */
  ownAppSteps?: string[]
  /** Set when the name alone does not say what it does: the card opens a details panel. */
  about?: ConnectorAboutInfo
}

/** Where a connector's own app sends you back after sign-in on this computer. */
/**
 * Secrets of a connector added before its catalog entry moved to a hosted server: Slack was a
 * local bot-token server. A saved one keeps its own token editor.
 */
export const LEGACY_STDIO_SECRETS: Record<string, CatalogSecret[]> = {
  slack: [
    { key: 'SLACK_BOT_TOKEN', label: 'Bot token', placeholder: 'xoxb-…' },
    { key: 'SLACK_TEAM_ID', label: 'Team ID', placeholder: 'T0…' }
  ]
}

export const OWN_APP_REDIRECT = `http://127.0.0.1:${MCP_OAUTH_REDIRECT_PORT}/callback`

export const CATEGORY_ORDER: CatalogCategory[] = [
  'Communication',
  'Docs & Knowledge',
  'Project & Issues',
  'Engineering',
  'Design',
  'Product & Analytics',
  'CRM & Sales',
  'Files & Storage',
  'Automation'
]

export const CONNECTOR_CATALOG: CatalogEntry[] = [
  // ---------- Communication ----------
  {
    id: 'gmail',
    name: 'Gmail',
    blurb: 'Read, draft, send email',
    category: 'Communication',
    color: '#EA4335',
    letter: 'M',
    transport: 'http',
    url: 'https://gmailmcp.googleapis.com/mcp/v1',
    auth: 'oauth',
    oauthClient: 'byo',
    docsUrl: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
    ready: true
  },
  {
    id: 'google-calendar',
    name: 'Google Calendar',
    blurb: 'Events, availability, scheduling',
    category: 'Communication',
    color: '#4285F4',
    letter: 'C',
    transport: 'http',
    url: 'https://calendarmcp.googleapis.com/mcp/v1',
    auth: 'oauth',
    oauthClient: 'byo',
    docsUrl: 'https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server',
    ready: true
  },
  {
    id: 'outlook',
    name: 'Outlook / 365',
    blurb: 'Microsoft mail + calendar',
    category: 'Communication',
    color: '#0078D4',
    letter: 'O',
    transport: 'http',
    url: 'https://',
    auth: 'oauth',
    docsUrl: 'https://learn.microsoft.com/',
    ready: false
  },
  {
    id: 'imap',
    name: 'Email (IMAP)',
    blurb: 'Any mailbox: Fastmail, iCloud, work mail',
    category: 'Communication',
    color: '#3B6E5A',
    letter: '@',
    transport: 'http',
    url: 'imap://',
    auth: 'token',
    secrets: [
      { key: 'IMAP_SERVER', label: 'IMAP server', placeholder: 'imap.fastmail.com' },
      { key: 'IMAP_USER', label: 'Email', placeholder: 'you@example.com' },
      { key: 'IMAP_PASSWORD', label: 'App password', placeholder: 'App password' }
    ],
    ready: true
  },
  {
    id: 'slack',
    name: 'Slack',
    blurb: 'Channels, DMs, search',
    category: 'Communication',
    color: '#4A154B',
    letter: 'S',
    // Slack's own hosted server. It registers no apps, so you bring your own Slack app.
    transport: 'http',
    url: 'https://mcp.slack.com/mcp',
    auth: 'oauth',
    secrets: [
      { key: 'OAUTH_CLIENT_ID', label: 'Client ID', placeholder: '1234567890.1234567890' },
      { key: 'OAUTH_CLIENT_SECRET', label: 'Client secret', placeholder: 'Client secret' }
    ],
    ownAppSteps: [
      'Open api.slack.com/apps and create an app for your workspace.',
      'Under Agents, turn on Slack Model Context Protocol (MCP) Server.',
      'Under OAuth & Permissions, add this redirect URL: {redirect}',
      'On the same page, add User Token Scopes for what you want: search:read.public, channels:history, chat:write.',
      'Under Basic Information, copy the Client ID and Client Secret into the fields below.'
    ],
    docsUrl: 'https://docs.slack.dev/ai/slack-mcp-server/connect-to-harnesses',
    ready: true
  },
  {
    id: 'discord',
    name: 'Discord',
    blurb: 'Servers, channels, messages',
    category: 'Communication',
    color: '#5865F2',
    letter: 'D',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'discord-mcp'],
    auth: 'token',
    secrets: [{ key: 'DISCORD_TOKEN', label: 'Bot token' }],
    docsUrl: 'https://discord.com/developers',
    ready: false
  },
  {
    id: 'zoom',
    name: 'Zoom',
    blurb: 'Meetings + recordings',
    category: 'Communication',
    color: '#2D8CFF',
    letter: 'Z',
    transport: 'http',
    url: 'https://',
    auth: 'oauth',
    docsUrl: 'https://developers.zoom.us/',
    ready: false
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    blurb: 'Messages (local bridge)',
    category: 'Communication',
    color: '#25D366',
    letter: 'W',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'whatsapp-mcp'],
    auth: 'token',
    secrets: [{ key: 'WHATSAPP_SESSION', label: 'Session / config' }],
    docsUrl: 'https://github.com/lharries/whatsapp-mcp',
    ready: false
  },
  {
    id: 'chime-scheduler',
    name: 'Chime Scheduler',
    blurb: 'Schedule Instagram, Facebook and X posts',
    category: 'Communication',
    color: '#0A66C2',
    letter: 'C',
    transport: 'http',
    url: 'https://schedule.getchime.co/mcp',
    auth: 'oauth',
    docsUrl: 'https://schedule.getchime.co/help',
    ready: true,
    about: {
      what: 'Write a social post in chat, say when, and Chime publishes it to the accounts you connect: LinkedIn, X, Instagram, Threads, Bluesky and more.',
      can: [
        'Schedule a post for a day and time, or post it now',
        'Add images or video',
        'Change, reschedule or cancel a post',
        'See what is scheduled and what needs attention'
      ],
      ask: ['Schedule this for Tuesday at 9am.', 'Post this now.', 'What do I have scheduled?'],
      signIn: 'Your email and a 6-digit code. Then each social network once, on its own page.',
      cost: 'Free on every network except X, which charges per post.',
      sent: 'The post, its time, and any images or video you add.',
      privacyUrl: 'https://schedule.getchime.co/privacy'
    }
  },

  // ---------- Docs & Knowledge ----------
  {
    id: 'notion',
    name: 'Notion',
    blurb: 'Pages, databases, docs',
    category: 'Docs & Knowledge',
    color: '#FFFFFF',
    letter: 'N',
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    auth: 'oauth',
    docsUrl: 'https://developers.notion.com/',
    ready: true
  },
  {
    id: 'confluence',
    name: 'Confluence',
    blurb: 'Atlassian wiki pages',
    category: 'Docs & Knowledge',
    color: '#172B4D',
    letter: 'C',
    transport: 'http',
    url: 'https://mcp.atlassian.com/v2/mcp',
    auth: 'oauth',
    docsUrl: 'https://www.atlassian.com/blog/announcements/remote-mcp-server',
    ready: false
  },
  {
    id: 'coda',
    name: 'Coda',
    blurb: 'Docs, tables, automations',
    category: 'Docs & Knowledge',
    color: '#F46A54',
    letter: 'C',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'coda-mcp'],
    auth: 'token',
    secrets: [{ key: 'CODA_API_KEY', label: 'API key' }],
    docsUrl: 'https://coda.io/developers',
    ready: false
  },
  {
    id: 'obsidian',
    name: 'Obsidian',
    blurb: 'Local markdown vault',
    category: 'Docs & Knowledge',
    color: '#7C3AED',
    letter: 'O',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'obsidian-mcp'],
    auth: 'token',
    secrets: [{ key: 'OBSIDIAN_VAULT_PATH', label: 'Vault path' }],
    docsUrl: 'https://obsidian.md/',
    ready: false
  },

  // ---------- Project & Issues ----------
  {
    id: 'linear',
    name: 'Linear',
    blurb: 'Issues, projects, cycles',
    category: 'Project & Issues',
    color: '#5E6AD2',
    letter: 'L',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    auth: 'oauth',
    docsUrl: 'https://linear.app/docs',
    ready: true
  },
  {
    id: 'jira',
    name: 'Jira',
    blurb: 'Atlassian issues + boards',
    category: 'Project & Issues',
    color: '#0052CC',
    letter: 'J',
    transport: 'http',
    url: 'https://mcp.atlassian.com/v2/mcp',
    auth: 'oauth',
    docsUrl: 'https://www.atlassian.com/blog/announcements/remote-mcp-server',
    ready: true
  },
  {
    id: 'asana',
    name: 'Asana',
    blurb: 'Tasks, projects, portfolios',
    category: 'Project & Issues',
    color: '#F06A6A',
    letter: 'A',
    transport: 'http',
    url: 'https://mcp.asana.com/sse',
    auth: 'oauth',
    docsUrl: 'https://developers.asana.com/',
    ready: false
  },
  {
    id: 'clickup',
    name: 'ClickUp',
    blurb: 'Tasks, docs, goals',
    category: 'Project & Issues',
    color: '#7B68EE',
    letter: 'C',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@clickup/mcp-server'],
    auth: 'token',
    secrets: [{ key: 'CLICKUP_API_KEY', label: 'API token' }],
    docsUrl: 'https://clickup.com/api',
    ready: false
  },
  {
    id: 'trello',
    name: 'Trello',
    blurb: 'Boards, cards, lists',
    category: 'Project & Issues',
    color: '#0079BF',
    letter: 'T',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'trello-mcp'],
    auth: 'token',
    secrets: [
      { key: 'TRELLO_API_KEY', label: 'API key' },
      { key: 'TRELLO_TOKEN', label: 'Token' }
    ],
    docsUrl: 'https://developer.atlassian.com/cloud/trello/',
    ready: false
  },
  {
    id: 'monday',
    name: 'Monday.com',
    blurb: 'Boards, items, workflows',
    category: 'Project & Issues',
    color: '#FF3D57',
    letter: 'M',
    transport: 'http',
    url: 'https://',
    auth: 'oauth',
    docsUrl: 'https://developer.monday.com/',
    ready: false
  },
  {
    id: 'shortcut',
    name: 'Shortcut',
    blurb: 'Stories, epics, iterations',
    category: 'Project & Issues',
    color: '#3A2EFF',
    letter: 'S',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@shortcut/mcp'],
    auth: 'token',
    secrets: [{ key: 'SHORTCUT_API_TOKEN', label: 'API token' }],
    docsUrl: 'https://developer.shortcut.com/',
    ready: false
  },

  // ---------- Engineering ----------
  {
    id: 'github',
    name: 'GitHub',
    blurb: 'Repos, issues, PRs, actions',
    category: 'Engineering',
    color: '#181717',
    letter: 'G',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    auth: 'token',
    secrets: [
      {
        key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        label: 'Personal access token',
        placeholder: 'github_pat_… or ghp_…'
      }
    ],
    docsUrl: 'https://github.com/settings/tokens',
    ready: false
  },
  {
    id: 'gitlab',
    name: 'GitLab',
    blurb: 'Repos, MRs, pipelines',
    category: 'Engineering',
    color: '#FC6D26',
    letter: 'G',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-gitlab'],
    auth: 'token',
    secrets: [{ key: 'GITLAB_PERSONAL_ACCESS_TOKEN', label: 'Access token' }],
    docsUrl: 'https://docs.gitlab.com/',
    ready: false
  },
  {
    id: 'sentry',
    name: 'Sentry',
    blurb: 'Errors, issues, traces',
    category: 'Engineering',
    color: '#362D59',
    letter: 'S',
    transport: 'http',
    url: 'https://mcp.sentry.dev/mcp',
    auth: 'oauth',
    docsUrl: 'https://docs.sentry.io/product/sentry-mcp/',
    ready: false
  },
  {
    id: 'vercel',
    name: 'Vercel',
    blurb: 'Deploys, projects, logs',
    category: 'Engineering',
    color: '#FFFFFF',
    letter: 'V',
    transport: 'http',
    url: 'https://mcp.vercel.com',
    auth: 'oauth',
    docsUrl: 'https://vercel.com/docs/mcp',
    ready: true
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    blurb: 'Workers, DNS, observability',
    category: 'Engineering',
    color: '#F38020',
    letter: 'C',
    transport: 'http',
    url: 'https://observability.mcp.cloudflare.com/sse',
    auth: 'oauth',
    docsUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/',
    ready: false
  },
  {
    id: 'stripe',
    name: 'Stripe',
    blurb: 'Payments, customers, invoices',
    category: 'Engineering',
    color: '#635BFF',
    letter: 'S',
    transport: 'http',
    url: 'https://mcp.stripe.com',
    auth: 'oauth',
    docsUrl: 'https://docs.stripe.com/mcp',
    ready: false
  },
  {
    id: 'pagerduty',
    name: 'PagerDuty',
    blurb: 'Incidents, on-call, alerts',
    category: 'Engineering',
    color: '#06AC38',
    letter: 'P',
    transport: 'http',
    url: 'https://',
    auth: 'oauth',
    docsUrl: 'https://developer.pagerduty.com/',
    ready: false
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    blurb: 'Query a database (read-only)',
    category: 'Engineering',
    color: '#336791',
    letter: 'P',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres'],
    auth: 'token',
    secrets: [
      { key: 'POSTGRES_CONNECTION_STRING', label: 'Connection string', placeholder: 'postgres://…' }
    ],
    docsUrl: 'https://www.postgresql.org/',
    ready: false
  },

  // ---------- Design ----------
  {
    id: 'figma',
    name: 'Figma',
    blurb: 'Designs, dev mode, components',
    category: 'Design',
    color: '#F24E1E',
    letter: 'F',
    transport: 'http',
    url: 'http://127.0.0.1:3845/sse',
    auth: 'none',
    docsUrl: 'https://help.figma.com/hc/en-us/articles/32132100833559',
    ready: false
  },
  {
    id: 'canva',
    name: 'Canva',
    blurb: 'Designs, brand, exports',
    category: 'Design',
    color: '#00C4CC',
    letter: 'C',
    transport: 'http',
    url: 'https://',
    auth: 'oauth',
    docsUrl: 'https://www.canva.dev/',
    ready: false
  },

  // ---------- Product & Analytics ----------
  {
    id: 'alfred',
    name: 'Alfred',
    blurb: 'Playbooks to build and grow a product',
    category: 'Product & Analytics',
    color: '#BCA2F2',
    letter: 'A',
    transport: 'http',
    url: 'https://www.wednesday.is/api/mcp',
    auth: 'oauth',
    docsUrl: 'https://www.wednesday.is/alfred/',
    ready: true,
    about: {
      what: 'Step-by-step playbooks for building and growing a product. Tell your AI the goal, Alfred gives it the plan, and it works through the steps with you.',
      can: [
        'Plan a product before any code is written',
        'Find a bug that keeps coming back',
        'Find where buyers drop off',
        'Set a price that keeps your margin',
        'Get listed on deal sites'
      ],
      ask: [
        'Use Alfred to find where my buyers drop off.',
        'Use Alfred to set my price so I earn more.',
        'Use Alfred to plan my product before I build it.'
      ],
      signIn: 'A Wednesday account, in your browser.',
      cost: 'Free to start. Alfred Pro is one payment and opens every playbook.',
      sent: 'Your goal and the details your AI includes when it asks for a playbook.',
      privacyUrl: 'https://www.wednesday.is/privacy-policy/'
    }
  },
  {
    id: 'posthog',
    name: 'PostHog',
    blurb: 'Product analytics, flags',
    category: 'Product & Analytics',
    color: '#1D4AFF',
    letter: 'P',
    transport: 'http',
    url: 'https://mcp.posthog.com/sse',
    auth: 'oauth',
    docsUrl: 'https://posthog.com/docs',
    ready: false
  },
  {
    id: 'amplitude',
    name: 'Amplitude',
    blurb: 'Events, funnels, cohorts',
    category: 'Product & Analytics',
    color: '#1F6FFF',
    letter: 'A',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'amplitude-mcp'],
    auth: 'token',
    secrets: [{ key: 'AMPLITUDE_API_KEY', label: 'API key' }],
    docsUrl: 'https://amplitude.com/docs',
    ready: false
  },
  {
    id: 'mixpanel',
    name: 'Mixpanel',
    blurb: 'Events, reports, insights',
    category: 'Product & Analytics',
    color: '#7856FF',
    letter: 'M',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'mixpanel-mcp'],
    auth: 'token',
    secrets: [{ key: 'MIXPANEL_SERVICE_ACCOUNT', label: 'Service account' }],
    docsUrl: 'https://developer.mixpanel.com/',
    ready: false
  },
  {
    id: 'intercom',
    name: 'Intercom',
    blurb: 'Conversations, users, help',
    category: 'Product & Analytics',
    color: '#1F8DED',
    letter: 'I',
    transport: 'http',
    url: 'https://mcp.intercom.com/sse',
    auth: 'oauth',
    docsUrl: 'https://developers.intercom.com/',
    ready: false
  },

  // ---------- CRM & Sales ----------
  {
    id: 'hubspot',
    name: 'HubSpot',
    blurb: 'CRM, contacts, deals',
    category: 'CRM & Sales',
    color: '#FF7A59',
    letter: 'H',
    transport: 'http',
    url: 'https://mcp.hubspot.com/anthropic',
    auth: 'oauth',
    docsUrl: 'https://developers.hubspot.com/mcp',
    ready: false
  },
  {
    id: 'salesforce',
    name: 'Salesforce',
    blurb: 'CRM objects, reports',
    category: 'CRM & Sales',
    color: '#00A1E0',
    letter: 'S',
    transport: 'http',
    url: 'https://',
    auth: 'oauth',
    docsUrl: 'https://developer.salesforce.com/',
    ready: false
  },
  {
    id: 'attio',
    name: 'Attio',
    blurb: 'CRM records, lists, notes',
    category: 'CRM & Sales',
    color: '#111111',
    letter: 'A',
    transport: 'http',
    url: 'https://mcp.attio.com/mcp',
    auth: 'oauth',
    docsUrl: 'https://developers.attio.com/',
    ready: true
  },
  {
    id: 'right-suite',
    name: 'Right Suite',
    blurb: 'Test price, copy and ads on buyers',
    category: 'CRM & Sales',
    color: '#1FA67F',
    letter: 'R',
    transport: 'http',
    url: 'https://www.rightsuite.co/api/mcp',
    auth: 'oauth',
    docsUrl: 'https://www.rightsuite.co/mcp',
    ready: true,
    about: {
      what: 'Try a price, page, ad or cold email on simulated buyers modelled on your audience before you spend money on it. You get a report on what they would do and why.',
      can: [
        'Test a price',
        'Find where a landing page loses people',
        'Compare your positioning with competitors',
        'Rank which customers would buy first',
        'Test an ad or a cold email'
      ],
      ask: [
        'Would they pay $49 a month for this?',
        'Where does my landing page lose people?',
        'Why would anyone pick us over Mixpanel?'
      ],
      signIn: 'A Right Suite account, in your browser.',
      cost: 'A new account gets one free test. After that a test uses 1 to 3 credits, bought on its site. A test takes about 10 to 20 minutes.',
      sent: 'The price, page, ad or email you ask it to test, and who it is for.',
      privacyUrl: 'https://www.rightsuite.co/privacy'
    }
  },

  // ---------- Files & Storage ----------
  {
    id: 'google-drive',
    name: 'Google Drive',
    blurb: 'Files, docs, sheets',
    category: 'Files & Storage',
    color: '#1FA463',
    letter: 'D',
    transport: 'http',
    url: 'https://workspacemcp.googleapis.com',
    auth: 'oauth',
    docsUrl: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
    ready: false
  },
  {
    id: 'airtable',
    name: 'Airtable',
    blurb: 'Bases, tables, records',
    category: 'Files & Storage',
    color: '#18BFFF',
    letter: 'A',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'airtable-mcp-server'],
    auth: 'token',
    secrets: [{ key: 'AIRTABLE_API_KEY', label: 'Personal access token', placeholder: 'pat…' }],
    docsUrl: 'https://airtable.com/developers',
    ready: false
  },
  {
    id: 'dropbox',
    name: 'Dropbox',
    blurb: 'Files and folders',
    category: 'Files & Storage',
    color: '#0061FF',
    letter: 'D',
    transport: 'http',
    url: 'https://',
    auth: 'oauth',
    docsUrl: 'https://www.dropbox.com/developers',
    ready: false
  },

  // ---------- Automation ----------
  {
    id: 'zapier',
    name: 'Zapier',
    blurb: '8,000+ apps via one connector',
    category: 'Automation',
    color: '#FF4F00',
    letter: 'Z',
    transport: 'http',
    url: 'https://mcp.zapier.com/api/mcp/mcp',
    auth: 'oauth',
    docsUrl: 'https://zapier.com/mcp',
    ready: false
  }
]

/**
 * Per-connector setup instructions, keyed by catalog id. This is catalog DATA and
 * lives here beside CONNECTOR_CATALOG (single source), not inlined in the
 * ConnectorsScreen view. Only connectors needing manual token setup have a hint;
 * OAuth ones authorize in-browser and rely on their docsUrl instead.
 */
export const CONNECTOR_SETUP_HINTS: Record<string, string> = {
  discord:
    'Discord Developer Portal → New Application → Bot → Reset/Copy Token. Enable the Message Content intent.',
  whatsapp:
    'Runs a local WhatsApp bridge. On first connect it shows a QR — scan it in WhatsApp → Linked Devices. Paste the session/config path it gives you.',
  coda: 'Coda → Account Settings → API Settings → Generate API token.',
  obsidian: 'Enter the absolute path to your Obsidian vault folder (e.g. /Users/you/Vault).',
  clickup: 'ClickUp → Settings → Apps → Generate (personal API token).',
  trello: 'Get your API key and token from https://trello.com/app-key.',
  shortcut: 'Shortcut → Settings → API Tokens → Generate Token.',
  github:
    'GitHub → Settings → Developer settings → Personal access tokens → generate one (repo + read:org scopes).',
  gitlab: 'GitLab → Preferences → Access Tokens → create one with the “api” scope.',
  postgres: 'Paste a (read-only) connection string: postgres://user:password@host:5432/dbname.',
  amplitude: 'Amplitude → Settings → Projects → copy the API Key.',
  mixpanel: 'Mixpanel → Project Settings → Service Accounts → create one.',
  airtable:
    'Airtable → Builder Hub → Personal access tokens → create a token (pat…) with the scopes/bases you need.'
}

/** Setup instructions for a connector id, or undefined when it has none. */
export function setupHintFor(id: string): string | undefined {
  return CONNECTOR_SETUP_HINTS[id]
}
