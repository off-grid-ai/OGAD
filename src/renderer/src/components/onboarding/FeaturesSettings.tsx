/**
 * Settings › Features: every feature once. Its star puts it first in the menu and in model setup (the
 * onboarding picks); its switch takes it off this computer. Pro keeps the switches, so the free build
 * shows the stars alone. A starred feature says whether it can run here, and its one step when not.
 */
import { useCallback, useEffect, useId, useState, type JSX } from 'react'
import { t } from '@offgrid/i18n'
import {
  featureRows,
  partReadiness,
  tierOf,
  type DeviceModels,
  type FeatureRow,
  type FeatureSwitches,
  type Readiness,
  type SwitchableFeature
} from '@offgrid/features'
import { StarIcon } from '@phosphor-icons/react'
import { Switch } from '@offgrid/operator-ui/operator/coss/switch'
import { readDeviceModels } from '@renderer/lib/device-models'
import { cn } from '@renderer/lib/utils'
import { useRendererEntitlement } from '@renderer/bootstrap/useRendererEntitlement'
import { SettingsCard } from '../SettingsCard'
import { IconTip } from '../IconTip'
import { ReadinessNotice } from '../ReadinessNotice'
import { Button } from '../ui/button'
import { PartIcon, ProTag } from './PickSteps'
import { loadPicks, savePicks, togglePartAnywhere, type Picks } from './picks'

type OnSwitch = (id: SwitchableFeature, on: boolean) => void

function Row({
  row,
  starred,
  onStar,
  readiness,
  on,
  onSwitch
}: Readonly<{
  row: FeatureRow
  starred: boolean
  onStar: () => void
  readiness: Readiness | null
  on: boolean
  onSwitch?: OnSwitch
}>): JSX.Element {
  const nameId = useId()
  const doesId = useId()
  const { switchId } = row
  const star = starred ? t('Shown first in your menu') : t('Show first in your menu')
  const text = (
    <>
      <PartIcon
        id={row.id}
        aria-hidden="true"
        className={cn('mt-0.5 h-4 w-4 shrink-0', on ? 'text-neutral-300' : 'text-neutral-600')}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span
            id={nameId}
            className={cn('text-[13px]', on ? 'text-neutral-200' : 'text-neutral-500')}
          >
            {t(row.name)}
          </span>
          {row.part && tierOf(row.part, 'desktop') === 'pro' ? <ProTag /> : null}
          {readiness?.ready ? (
            <span className="font-mono text-[10px] uppercase tracking-widest text-green-500">
              {t('Ready')}
            </span>
          ) : null}
        </span>
        <span id={doesId} className="mt-0.5 block text-[11.5px] leading-relaxed text-neutral-500">
          {t(row.does)}
        </span>
      </span>
    </>
  )
  const body = 'flex min-w-0 flex-1 items-start gap-2.5'
  return (
    <li className="px-2 py-2">
      <div className="flex items-start gap-1.5">
        {row.part ? (
          <IconTip label={star}>
            <Button
              variant="ghost"
              size="icon-sm"
              className="-mt-1 shrink-0"
              aria-pressed={starred}
              aria-label={`${t(row.name)}: ${star}`}
              data-testid={`feature-star-${row.id}`}
              disabled={!on}
              onClick={onStar}
            >
              <StarIcon
                weight={starred && on ? 'fill' : 'regular'}
                className={cn('h-4 w-4', starred && on ? 'text-green-500' : 'text-neutral-600')}
              />
            </Button>
          </IconTip>
        ) : (
          <span className="w-7 shrink-0" />
        )}
        {switchId && onSwitch && !row.follows ? (
          // Anywhere on the words flips it, as on the switch itself.
          <label className={cn(body, 'cursor-pointer')}>
            {text}
            <Switch
              checked={on}
              onCheckedChange={(next) => onSwitch(switchId, next)}
              aria-labelledby={nameId}
              aria-describedby={doesId}
            />
          </label>
        ) : (
          <div className={body}>{text}</div>
        )}
      </div>
      {readiness && !readiness.ready ? (
        <ReadinessNotice readiness={readiness} className="pl-[3.75rem] pt-1" />
      ) : null}
    </li>
  )
}

export function FeaturesSettings({
  switches,
  onSwitch
}: Readonly<{ switches?: FeatureSwitches; onSwitch?: OnSwitch }>): JSX.Element {
  const [picks, setPicks] = useState<Picks>(loadPicks)
  const [models, setModels] = useState<DeviceModels | null>(null)
  const { isPro } = useRendererEntitlement()
  const refresh = useCallback(() => {
    readDeviceModels()
      .then(setModels)
      .catch(() => setModels(null))
  }, [])
  // Read again when the window comes back: the step for a row (Models, a download) happens elsewhere.
  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])
  const isOn = (row: FeatureRow): boolean => !row.switchId || !switches || switches[row.switchId]
  const readinessOf = ({ part }: FeatureRow): Readiness | null =>
    part && models && (tierOf(part, 'desktop') !== 'pro' || isPro)
      ? partReadiness(part.modelKinds, models)
      : null
  const star = (id: string): void => {
    const next = togglePartAnywhere(picks, id)
    setPicks(next)
    savePicks(next)
    refresh()
  }
  return (
    <SettingsCard
      title="Features"
      summary={
        onSwitch
          ? "Star what leads your menu. Switch off what you don't use."
          : 'Star what you use. It leads your menu and model setup.'
      }
      delay={0.12}
    >
      <div className="grid gap-4">
        <p className="text-xs text-neutral-400">
          {t('Star what you use most: it leads your menu and model setup.')}{' '}
          {onSwitch
            ? t("Switch off what you don't use: it leaves this computer and your paired devices.")
            : null}
        </p>
        <div className="columns-1 gap-4 lg:columns-2 2xl:columns-3">
          {featureRows('desktop').map(({ group, rows }) => (
            <section
              key={group.id}
              aria-labelledby={`features-${group.id}`}
              className="mb-4 break-inside-avoid"
            >
              <h4
                id={`features-${group.id}`}
                className="mb-1.5 font-mono text-[10px] uppercase tracking-widest text-neutral-500"
              >
                {t(group.name)}
              </h4>
              <ul className="divide-y divide-neutral-800 rounded-xl border border-neutral-800 bg-neutral-950/40">
                {rows.map((row) => {
                  const on = isOn(row)
                  const starred = !!row.part && picks.parts.includes(row.part.id)
                  return (
                    <Row
                      key={row.id}
                      row={row}
                      starred={starred}
                      onStar={() => star(row.id)}
                      readiness={starred && on ? readinessOf(row) : null}
                      on={on}
                      onSwitch={onSwitch}
                    />
                  )
                })}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </SettingsCard>
  )
}
