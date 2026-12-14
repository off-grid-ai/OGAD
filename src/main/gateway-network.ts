// The "other devices can use these models" switch on the Gateway screen. This module owns the
// saved value; the gateway (model-server.ts) only asks it where to listen.
import { GATEWAY_ON_NETWORK_SETTING } from '../shared/ports'
import { getSetting, saveSetting } from './database'
import { rebindModelServer, setGatewayNetworkSource } from './model-server'

/** On unless the person turned it off. */
export function gatewayOnNetwork(): boolean {
  return getSetting<unknown>(GATEWAY_ON_NETWORK_SETTING, true) !== false
}

/** Save the switch and bind the running gateway again, so the change holds now. */
export async function setGatewayOnNetwork(on: boolean): Promise<void> {
  const previous = gatewayOnNetwork()
  saveSetting(GATEWAY_ON_NETWORK_SETTING, on)
  try {
    await rebindModelServer()
  } catch (error) {
    // The gateway did not bind again. Keep the saved switch where the person last saw it, so the
    // next start does not open the gateway to the network they just closed it to.
    saveSetting(GATEWAY_ON_NETWORK_SETTING, previous)
    throw error
  }
}

/** At boot, before the gateway starts: it reads the saved switch from here. */
export function connectGatewayNetworkSetting(): void {
  setGatewayNetworkSource(gatewayOnNetwork)
}
