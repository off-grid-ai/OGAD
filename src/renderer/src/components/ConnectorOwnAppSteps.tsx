import type { ReactElement } from 'react'
import { CopyButton } from './ui/CopyButton'
import { OWN_APP_REDIRECT } from './connectorCatalog'

/**
 * How to make your own app for a service that registers none (Slack), step by step, above the
 * fields its keys go in. The step with `{redirect}` shows this computer's sign-in address, ready to
 * copy into the service.
 */
export function ConnectorOwnAppSteps({
  service,
  steps,
  docsUrl
}: {
  service: string
  steps: string[]
  docsUrl?: string
}): ReactElement {
  return (
    <div className="space-y-2">
      <ol className="list-decimal space-y-2 pl-4 text-[12px] leading-relaxed text-neutral-500 marker:text-neutral-400">
        {steps.map((step) => {
          const [before, after] = step.split('{redirect}')
          return (
            <li key={step}>
              {before}
              {after !== undefined && (
                <span className="mt-1 flex items-center gap-2 rounded-md bg-neutral-500/10 py-1 pr-1 pl-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-neutral-300">
                    {OWN_APP_REDIRECT}
                  </code>
                  <CopyButton text={OWN_APP_REDIRECT} />
                </span>
              )}
              {after}
            </li>
          )
        })}
      </ol>
      {docsUrl && (
        <a
          href={docsUrl}
          target="_blank"
          rel="noreferrer"
          className="text-[12px] text-green-500 hover:underline"
        >
          {service}&apos;s guide →
        </a>
      )}
    </div>
  )
}
