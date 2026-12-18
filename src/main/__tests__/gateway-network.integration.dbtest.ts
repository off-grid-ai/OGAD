import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { GATEWAY_ON_NETWORK_SETTING } from '../../shared/ports'

// A real app database in its own profile: the switch is read and written where the app keeps it.
const previousDataDir = process.env.OFFGRID_DATA_DIR
process.env.OFFGRID_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-gateway-network-'))

const { getSetting, saveSetting } = await import('../database')
const { connectGatewayNetworkSetting, gatewayOnNetwork, setGatewayOnNetwork } =
  await import('../gateway-network')
const { gatewayBindHost, gatewayState, startModelServer, stopModelServer } = await import('../model-server')

const lanAddress = Object.values(os.networkInterfaces())
  .flatMap((addresses) => addresses ?? [])
  .find((address) => address.family === 'IPv4' && !address.internal)?.address

function listen(server: net.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
}

afterAll(() => {
  stopModelServer()
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
})

describe('the saved gateway network switch', () => {
  it('is on for a profile that never set it', () => {
    connectGatewayNetworkSetting()
    expect(gatewayOnNetwork()).toBe(true)
    expect(gatewayBindHost()).toBe('0.0.0.0')
  })

  it('turned off, is saved and the gateway listens on this computer only', async () => {
    await setGatewayOnNetwork(false)
    expect(getSetting(GATEWAY_ON_NETWORK_SETTING, true)).toBe(false)
    expect(gatewayBindHost()).toBe('127.0.0.1')
  })

  it('reads anything but an explicit off as on', () => {
    saveSetting(GATEWAY_ON_NETWORK_SETTING, 'yes')
    expect(gatewayOnNetwork()).toBe(true)
  })

  // The gateway listens on this computer only; another process holds its port on the network
  // address, so turning the switch on cannot bind again.
  it.skipIf(!lanAddress)('turned on but unable to bind again, stays saved off', async () => {
    saveSetting(GATEWAY_ON_NETWORK_SETTING, false)
    const probe = net.createServer()
    await listen(probe, 0, '127.0.0.1')
    const port = (probe.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    await startModelServer(port)
    const holder = net.createServer()
    await listen(holder, port, lanAddress ?? '')

    try {
      await expect(setGatewayOnNetwork(true)).rejects.toThrow(`Gateway port ${port} is taken`)
      expect(getSetting(GATEWAY_ON_NETWORK_SETTING, true)).toBe(false)
      expect(gatewayBindHost()).toBe('127.0.0.1')
      // The reason reaches System health until the gateway listens again.
      const state = gatewayState()
      expect(state.listening || state.reason.includes(String(port))).toBe(true)
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()))
    }
  })
})

// System health shows this: the fact itself, so a busy app is never called down.
describe('whether the gateway is up', () => {
  it('follows the port it holds', async () => {
    stopModelServer()
    expect(gatewayState().listening).toBe(false)
    await startModelServer(0)
    expect(gatewayState()).toEqual({ listening: true, reason: '' })
  })
})
