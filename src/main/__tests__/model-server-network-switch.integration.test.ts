import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  gatewayBindHost,
  getGatewayPort,
  rebindModelServer,
  setGatewayNetworkSource,
  startModelServer,
  stopModelServer
} from '../model-server'

// The real gateway on a real socket. The saved switch is the one seam: gateway-network.ts reads it
// from the app database, which this runner cannot load, so the test holds it in a variable.
const previousDataDir = process.env.OFFGRID_DATA_DIR
let onNetwork = true
let port = 0

const lanAddress = Object.values(os.networkInterfaces())
  .flatMap((addresses) => addresses ?? [])
  .find((address) => address.family === 'IPv4' && !address.internal)?.address

async function freeLoopbackPort(): Promise<number> {
  const probe = net.createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolve)
  })
  const free = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return free
}

function connects(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const finish = (accepted: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(accepted)
    }
    socket.setTimeout(1_000)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

beforeAll(async () => {
  process.env.OFFGRID_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'offgrid-gateway-switch-'))
  port = await freeLoopbackPort()
})

afterAll(() => {
  stopModelServer()
  setGatewayNetworkSource(() => true)
  if (previousDataDir === undefined) delete process.env.OFFGRID_DATA_DIR
  else process.env.OFFGRID_DATA_DIR = previousDataDir
})

describe('gateway network switch', () => {
  it('lets other devices in before the app hands over the saved switch', () => {
    expect(gatewayBindHost()).toBe('0.0.0.0')
  })

  it('starts on this computer only when the switch is off', async () => {
    setGatewayNetworkSource(() => onNetwork)
    onNetwork = false
    await startModelServer(port)

    expect(gatewayBindHost()).toBe('127.0.0.1')
    expect(await connects('127.0.0.1')).toBe(true)
    if (lanAddress) expect(await connects(lanAddress)).toBe(false)
  })

  it('turned on, the running gateway opens to the network on the same port', async () => {
    onNetwork = true
    await rebindModelServer()

    expect(getGatewayPort()).toBe(port)
    expect(await connects('127.0.0.1')).toBe(true)
    if (lanAddress) expect(await connects(lanAddress)).toBe(true)
  })

  it('turned off, an open connection from the network is dropped and this computer keeps working', async () => {
    const held = lanAddress ? net.connect({ host: lanAddress, port }) : null
    // The gateway drops the connection; macOS can deliver that drop as a reset. Any other error
    // on this socket fails the test.
    const dropErrors: string[] = []
    held?.on('error', (error: NodeJS.ErrnoException) => dropErrors.push(String(error.code)))
    const dropped = held
      ? new Promise<void>((resolve) => held.once('close', () => resolve()))
      : null
    if (held) await new Promise<void>((resolve) => held.once('connect', () => resolve()))

    onNetwork = false
    await rebindModelServer()
    await dropped
    expect(dropErrors.filter((code) => code !== 'ECONNRESET')).toEqual([])

    expect(getGatewayPort()).toBe(port)
    expect(await connects('127.0.0.1')).toBe(true)
    if (lanAddress) expect(await connects(lanAddress)).toBe(false)
  })

  it('a stopped gateway stays stopped; the next start reads the switch', async () => {
    stopModelServer()
    onNetwork = true
    await rebindModelServer()

    expect(await connects('127.0.0.1')).toBe(false)
  })

  // Another process takes the port on the network address while the gateway listens on this
  // computer only, so turning the switch on cannot bind every interface on that port.
  it.skipIf(!lanAddress)(
    'a rebind keeps its port or fails, and the next rebind binds it once it is free',
    async () => {
      onNetwork = false
      await startModelServer(port)
      const holder = net.createServer()
      await new Promise<void>((resolve, reject) => {
        holder.once('error', reject)
        holder.listen(port, lanAddress, () => resolve())
      })

      onNetwork = true
      await expect(rebindModelServer()).rejects.toThrow(`Gateway port ${port} is taken`)
      expect(await connects('127.0.0.1')).toBe(false)

      await new Promise<void>((resolve) => holder.close(() => resolve()))
      await rebindModelServer()

      expect(getGatewayPort()).toBe(port)
      expect(await connects('127.0.0.1')).toBe(true)
    }
  )

  it('starts on the next port when another program takes its own just before it listens', async () => {
    stopModelServer()
    onNetwork = false
    const wanted = await freeLoopbackPort()
    const other = net.createServer()
    // The other program gets in between the look for a free port and the gateway's own listen.
    const gateway = http.Server.prototype
    const listen = gateway.listen
    gateway.listen = function (this: http.Server, ...how: unknown[]) {
      gateway.listen = listen
      other.listen(wanted, '127.0.0.1', () => Reflect.apply(listen, this, how))
      return this
    } as typeof listen
    try {
      await startModelServer(wanted)
      expect(getGatewayPort()).toBeGreaterThan(wanted)
      port = getGatewayPort()
      expect(await connects('127.0.0.1')).toBe(true)
    } finally {
      gateway.listen = listen
      await new Promise<void>((resolve) => other.close(() => resolve()))
    }
  })
})
