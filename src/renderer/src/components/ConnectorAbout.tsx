import type { ReactElement, ReactNode } from 'react'
import { IconX } from '@tabler/icons-react'
import type { ConnectorAbout as ConnectorAboutText } from '@offgrid/features'
import type { CatalogEntry } from './connectorCatalog'
import { SidePanel } from './SidePanel'
import { IconTip } from './IconTip'
import { Button } from './ui/button'

function Section({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <section className="space-y-1">
      <h3 className="text-[11px] uppercase tracking-widest text-neutral-500">{title}</h3>
      <div className="text-sm leading-relaxed text-neutral-300">{children}</div>
    </section>
  )
}

/** What a connector does, what to ask it, what it costs and what it receives. */
export function ConnectorAbout({
  about,
  docsUrl
}: {
  about: ConnectorAboutText
  docsUrl?: string
}): ReactElement {
  return (
    <div className="space-y-5">
      <p className="text-sm leading-relaxed text-neutral-200">{about.what}</p>
      <Section title="What you can do">
        <ul className="space-y-1">
          {about.can.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </Section>
      <Section title="Try asking in chat">
        <ul className="space-y-1">
          {about.ask.map((prompt) => (
            <li key={prompt} className="select-text">
              “{prompt}”
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Sign-in">{about.signIn}</Section>
      <Section title="Cost">{about.cost}</Section>
      <Section title="What it receives">{about.sent}</Section>
      <p className="flex gap-4 text-xs">
        {docsUrl && (
          <a
            href={docsUrl}
            target="_blank"
            rel="noreferrer"
            className="text-green-500 hover:underline"
          >
            Learn more
          </a>
        )}
        <a
          href={about.privacyUrl}
          target="_blank"
          rel="noreferrer"
          className="text-green-500 hover:underline"
        >
          Privacy policy
        </a>
      </p>
    </div>
  )
}

/** The details panel a catalog card opens, with its Connect control kept in reach at the foot. */
export function ConnectorAboutPanel({
  entry,
  about,
  icon,
  onClose,
  children
}: {
  entry: CatalogEntry
  about: ConnectorAboutText
  icon: ReactNode
  onClose: () => void
  children: ReactNode
}): ReactElement {
  return (
    <SidePanel ariaLabel={`About ${entry.name}`} onClose={onClose} className="w-[420px]">
      <div className="flex items-center gap-3 border-b border-neutral-800 px-4 py-3">
        {icon}
        <h2 className="min-w-0 flex-1 truncate text-xl font-light tracking-tight text-neutral-100">
          {entry.name}
        </h2>
        <IconTip label="Close">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Close"
            onClick={onClose}
            className="text-neutral-300 hover:text-white"
          >
            <IconX className="h-4 w-4" />
          </Button>
        </IconTip>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <ConnectorAbout about={about} docsUrl={entry.docsUrl} />
      </div>
      <div className="flex justify-end border-t border-neutral-800 px-4 py-3">{children}</div>
    </SidePanel>
  )
}
