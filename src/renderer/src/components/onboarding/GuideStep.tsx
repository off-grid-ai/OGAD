/**
 * Onboarding's third step: how the picks work, laid out the way the phone app lays it out on an
 * iPad held sideways. Every pick is a tile with a real screen of it, filling the window; a click
 * opens its guide page (the picture beside the words, More like this under it). The pages, pictures
 * and Ask box are the guide's own, so they match what the app shows later. Under a Pro feature: the
 * price, Get Pro and Enter license key. Under Integrations: the connections, inline.
 */
import { t } from '@offgrid/i18n'
import { useMemo, useState, type JSX } from 'react'
import { guideTopicsFor } from '@offgrid/features'
import { GUIDE_STARTERS } from '@offgrid/models'
import { ArrowLeftIcon, CpuIcon, GlobeIcon, SparkleIcon } from '@phosphor-icons/react'
import { Checkbox } from '@offgrid/operator-ui/operator/coss/checkbox'
import { PageHeader } from '@offgrid/operator-ui/operator/experience'
import { currentPlatform, deviceNoun } from '@renderer/lib/device'
import { cn } from '@renderer/lib/utils'
import { OFF_GRID_WEBSITE_URL, openExternal } from '@renderer/constants/links'
import { withUtm } from '@offgrid/core/shared/utm'
import type { ViewMode } from '@renderer/lib/view-modes'
import { AskPane, TopicDetail } from '../FeatureGuide'
import { QuickConnections } from '../QuickConnections'
import { LicenseActivation } from '../pro/UpgradeScreen'
import { WhatWeShareDialog } from '../analytics/WhatWeShareDialog'
import { Button } from '../ui/button'
import { GuideTiles } from '../guide/GuideTiles'
import { guideTopics, type GuideTopic } from '../guide/guideKnowledge'
import type { Picks } from './picks'
import { useProActive } from './useProActive'

/** The guide topic that holds the connections. */
const CONNECTIONS_TOPIC = 'connectors'

/** What How it works shows: every pick as a tile, one pick's page, or the Ask box. */
export type GuideView = 'picks' | 'ask' | { topic: string }

function ProOffer(): JSX.Element {
  const [keyOpen, setKeyOpen] = useState(false)
  return (
    <div
      className="grid gap-3 rounded-xl border border-border bg-card/60 p-4"
      data-testid="onboarding-pro-offer"
    >
      <p className="text-sm text-foreground">
        Pro: $119 once or $7.99 a month. One license covers up to 5 devices.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => openExternal(withUtm(OFF_GRID_WEBSITE_URL, 'onboarding-guide'))}
        >
          Get Pro
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-expanded={keyOpen}
          onClick={() => setKeyOpen((v) => !v)}
        >
          Enter license key
        </Button>
      </div>
      {keyOpen ? <LicenseActivation /> : null}
    </div>
  )
}

/**
 * The analytics opt-in, unticked unless ticked. It sits in the onboarding bar on How it works, so it
 * is in view on every page of the step, whichever pick is open.
 */
export function AnalyticsOptIn({
  checked,
  onChange
}: Readonly<{ checked: boolean; onChange: (on: boolean) => void }>): JSX.Element {
  const [sharingOpen, setSharingOpen] = useState(false)
  return (
    <div className="min-w-0">
      {/* The box sits on the label's line; the sentence under it starts where the label does. */}
      <div className="flex items-center gap-2.5">
        <Checkbox
          id="onboarding-share-analytics"
          checked={checked}
          onCheckedChange={(value) => onChange(value === true)}
        />
        <label
          htmlFor="onboarding-share-analytics"
          className="cursor-pointer text-xs leading-4 text-foreground"
        >
          Share anonymous stats and crash reports
        </label>
      </div>
      <div className="min-w-0 pl-6.5">
        <p className="text-xs text-muted-foreground">
          {t('Helps us fix what breaks. Your chats never leave this {0}.', deviceNoun())}{' '}
          <button
            type="button"
            onClick={() => setSharingOpen(true)}
            className="text-foreground underline underline-offset-2"
          >
            What we share
          </button>
        </p>
      </div>
      <WhatWeShareDialog open={sharingOpen} onOpenChange={setSharingOpen} />
    </div>
  )
}

export function GuideStep({
  picks,
  view,
  onView,
  onConnectionBusy,
  onOpen
}: Readonly<{
  picks: Picks
  view: GuideView
  onView: (view: GuideView) => void
  onConnectionBusy: (busy: boolean) => void
  /** A way into a feature ("Open Scribe"): finish setup, then land there. */
  onOpen: (view: ViewMode) => void
}>): JSX.Element {
  const hasPro = useProActive()
  const ids = guideTopicsFor(picks.parts.length ? picks.parts : ['chat'], 'desktop')
  // The Ask box answers from what this computer has; a pick it does not have yet still shows.
  const topics = useMemo(() => guideTopics(currentPlatform()), [])
  const withUnsupported = useMemo(() => guideTopics(currentPlatform(), { unsupported: true }), [])
  const [pending, setPending] = useState<{ question: string; at: number } | null>(null)
  const topic =
    typeof view === 'object' ? withUnsupported.find((x) => x.id === view.topic) : undefined
  const showTopic = (id: string): void => onView({ topic: id })
  const ask = (question: string): void => {
    // `at` tells two asks of the same question apart, so each one is asked.
    setPending((prev) => ({ question, at: (prev?.at ?? 0) + 1 }))
    onView('ask')
  }

  const footer = (shown: GuideTopic): JSX.Element | null => {
    if (shown.id === CONNECTIONS_TOPIC) {
      return (
        <div className="grid gap-2">
          <QuickConnections onBusyChange={onConnectionBusy} />
          <p className="text-xs text-muted-foreground">
            Optional. You can add or change connections in Connectors later.
          </p>
        </div>
      )
    }
    // A Pro feature shows how to get Pro until a license is active.
    const offer = shown.pro && !hasPro ? <ProOffer /> : null
    if (!shown.notHere) return offer
    return (
      <div className="grid gap-3">
        <p className="text-sm text-muted-foreground" data-testid="onboarding-not-here">
          {t(
            'Coming to this {0} soon. Your license also works on the other computers Off Grid AI runs on.',
            deviceNoun()
          )}
        </p>
        {offer}
      </div>
    )
  }

  const backToPicks = (
    <Button
      variant="ghost"
      size="sm"
      className="w-fit"
      onClick={() => onView('picks')}
      data-testid="onboarding-your-picks"
    >
      <ArrowLeftIcon className="h-4 w-4" />
      Your picks
    </Button>
  )

  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-3">
      {view === 'picks' ? null : backToPicks}
      {view === 'picks' ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(260px,1fr)_minmax(0,3fr)] gap-10">
          <div className="flex min-h-0 flex-col gap-6 overflow-y-auto">
            <PageHeader
              eyebrow={t('How it works')}
              title="Your picks"
              description="Click one to see how it works. Next we set up its models."
            />
            <Button
              variant="outline"
              className="w-fit"
              onClick={() => onView('ask')}
              data-testid="onboarding-ask"
            >
              <SparkleIcon className="h-4 w-4" />
              Ask about Off Grid AI
            </Button>
            {/* Questions to start from: each one asks at once, answered by the guide itself. */}
            <ul className="grid gap-1" aria-label="Questions to start from">
              {GUIDE_STARTERS.desktop.map((question) => (
                <li key={question}>
                  <button
                    type="button"
                    onClick={() => ask(question)}
                    className="w-full rounded-lg border border-transparent px-3 py-2 text-left text-sm text-muted-foreground transition-colors hover:border-border hover:text-foreground"
                  >
                    {question}
                  </button>
                </li>
              ))}
            </ul>
            <div
              className="mt-auto grid gap-1.5 text-xs text-muted-foreground"
              data-testid="onboarding-where"
            >
              <p className="flex items-start gap-2 text-foreground">
                <CpuIcon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                {t("Models run in your {0}'s memory.", deviceNoun())}
              </p>
              <p className="flex items-start gap-2">
                <GlobeIcon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />A model
                server you add gets prompts only while you select it. Sync never copies its API keys
                to your phone.
              </p>
            </div>
          </div>
          <GuideTiles
            ids={ids}
            only
            onPick={showTopic}
            testIdPrefix="onboarding-topic"
            label="Features"
          />
        </div>
      ) : null}
      {topic ? (
        <div key={topic.id} className="min-h-0 flex-1 overflow-y-auto">
          <TopicDetail
            topic={topic}
            topics={withUnsupported}
            isPro={hasPro}
            onOpen={onOpen}
            onShow={showTopic}
            onAsk={ask}
            footer={footer(topic)}
            quiet
          />
        </div>
      ) : null}
      {/* The Ask box stays mounted, so a conversation is still there after looking at a pick. The
          picks stay beside it, one click from their pages. */}
      <div
        className={cn(
          'grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-10',
          view !== 'ask' && 'hidden'
        )}
      >
        <AskPane
          topics={topics}
          isPro={hasPro}
          onShow={showTopic}
          onOpen={onOpen}
          pending={pending}
        />
        {view === 'ask' ? (
          <GuideTiles ids={ids} onPick={showTopic} testIdPrefix="onboarding-ask-topic" />
        ) : null}
      </div>
    </div>
  )
}
