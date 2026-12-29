import type { EngineDevice, EngineRanOn, EngineRequest, RoutePlan } from '@offgrid/models'

/**
 * What a /v1/run request holds us to: nothing, the engine it named, or the exact engine and device planned.
 * A request that names only an engine never chose a device, so that engine may move to its next one
 * (DirectML does not start on a PC with no graphics card) and the reply says it moved. The processor is
 * never that next one: work that drops to it is refused, not passed off.
 */
export type EnginePin = 'none' | 'engine' | 'place'

export function pinOf(
  plan: Pick<RoutePlan, 'allowFallbacks'>,
  { engine, device, provider }: Pick<EngineRequest, 'engine' | 'device' | 'provider'>
): EnginePin {
  if (plan.allowFallbacks) return 'none'
  return engine && !device && provider?.allow_fallbacks === undefined ? 'engine' : 'place'
}

/** Work held to its engine may change graphics device, never drop to the processor or to a device nobody can name. */
export function pinAllows(
  pin: EnginePin,
  planned: EngineDevice,
  ran: EngineRanOn['device']
): boolean {
  return (
    pin === 'none' || ran === planned || (pin === 'engine' && ran !== 'cpu' && ran !== 'unknown')
  )
}

/** Another build of the same engine on the same device still meets a pin. */
export function pinMissed(pin: EnginePin, ran: EngineRanOn): boolean {
  if (pin === 'none') return false
  return ran.fallback_from.some(
    ({ runtime, device }) => runtime !== ran.runtime || !pinAllows(pin, device, ran.device)
  )
}
