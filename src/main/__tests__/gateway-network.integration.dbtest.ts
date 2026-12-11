import fs from 'node:fs'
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
const { gatewayBindHost } = await import('../model-server')

afterAll(() => {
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
})
