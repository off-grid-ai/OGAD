// @vitest-environment node
import { describe, it, expect } from 'vitest'
import net from 'node:net'
import {
  engineCanListen,
  portCandidates,
  isPortFree,
  isPortFreeOnAll,
  listenPastTaken,
  pickFreePort,
  preferredPort,
  onIsolatedProfile
} from '../free-port'
import { GATEWAY_PORT, ISOLATED_GATEWAY_PORT } from '../../shared/ports'

describe('portCandidates — gradual +1 increments', () => {
  it('starts at the preferred port and steps up by 1', () => {
    expect(portCandidates(7878, 3)).toEqual([7878, 7879, 7880])
  })
  it('clamps at the top of the TCP range', () => {
    expect(portCandidates(65534, 10)).toEqual([65534, 65535])
  })
  it('always yields at least the preferred port', () => {
    expect(portCandidates(8439, 0)).toEqual([8439])
  })
})

describe('pickFreePort — first free at/after preferred (fake probe)', () => {
  it('returns the preferred port when it is free', async () => {
    expect(await pickFreePort(8439, async () => true)).toBe(8439)
  })
  it('increments past busy ports to the first free one', async () => {
    const busy = new Set([8439, 8440])
    const tried: number[] = []
    const got = await pickFreePort(8439, async (p) => {
      tried.push(p)
      return !busy.has(p)
    })
    expect(got).toBe(8441)
    expect(tried).toEqual([8439, 8440, 8441]) // scanned upward in single steps
  })
  it('returns null when the whole window is busy', async () => {
    expect(await pickFreePort(7878, async () => false, 5)).toBeNull()
  })
})

describe('isPortFree — real socket probe', () => {
  it('reports a port occupied by a real listener as NOT free, and a free one as free', async () => {
    const srv = net.createServer()
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const taken = (srv.address() as net.AddressInfo).port
    try {
      expect(await isPortFree(taken)).toBe(false)
      // The next port up is almost certainly free on a test host; scan a small window to be safe.
      const free = await pickFreePort(taken + 1, (p) => isPortFree(p), 50)
      expect(free).not.toBeNull()
      expect(await isPortFree(free as number)).toBe(true)
    } finally {
      await new Promise<void>((r) => srv.close(() => r()))
    }
  })

  it('starting AT a genuinely occupied port, moves to a different free port (any occupant)', async () => {
    // This is the behaviour prepareModelPort relies on after the fix: when the preferred port is
    // held by ANYTHING (not just a recognized llama-server), scanning from that port returns a
    // different, free port rather than dead-ending on the occupied one. The listener here is a plain
    // socket — exactly the NON-llama blocker the old liveOwners-only gate missed.
    const srv = net.createServer()
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const taken = (srv.address() as net.AddressInfo).port
    try {
      const chosen = await pickFreePort(taken, (p) => isPortFree(p), 50)
      expect(chosen).not.toBeNull()
      expect(chosen).not.toBe(taken)
      expect(await isPortFree(chosen as number)).toBe(true)
    } finally {
      await new Promise<void>((r) => srv.close(() => r()))
    }
  })
})

describe('isPortFreeOnAll — a gateway on every interface never takes a port held on loopback', () => {
  it('counts a port held on 127.0.0.1 as taken, though 0.0.0.0 could still bind it', async () => {
    const loopbackOnly = net.createServer()
    await new Promise<void>((r) => loopbackOnly.listen(0, '127.0.0.1', r))
    const held = (loopbackOnly.address() as net.AddressInfo).port
    try {
      expect(await isPortFreeOnAll(held, ['0.0.0.0', '127.0.0.1'])).toBe(false)
      const picked = await pickFreePort(held, (p) => isPortFreeOnAll(p, ['0.0.0.0', '127.0.0.1']))
      expect(picked).not.toBe(held)
      expect(picked).not.toBeNull()
    } finally {
      await new Promise<void>((r) => loopbackOnly.close(() => r()))
    }
  })
})

describe('preferredPort — an env override moves a dev or test build, never an installed app', () => {
  it('uses the override in an unpackaged build', () => {
    expect(preferredPort(7878, '17878', false)).toBe(17878)
  })
  it('keeps the fixed port in a packaged build, whatever the override says', () => {
    expect(preferredPort(7878, '17878', true)).toBe(7878)
  })
  it('keeps the fixed port when the override is missing or not a port', () => {
    for (const value of [undefined, '', 'abc', '0', '70000', '78.5']) {
      expect(preferredPort(7878, value, false)).toBe(7878)
    }
  })
})

describe("preferredPort — a throwaway profile never takes the person's own port", () => {
  it('moves an unpackaged run on a throwaway profile off the fixed gateway port', () => {
    expect(preferredPort(GATEWAY_PORT, undefined, false, true)).toBe(ISOLATED_GATEWAY_PORT)
    expect(ISOLATED_GATEWAY_PORT).not.toBe(GATEWAY_PORT)
  })
  it('lets an explicit override win on a throwaway profile', () => {
    expect(preferredPort(GATEWAY_PORT, '7889', false, true)).toBe(7889)
  })
  it('keeps the fixed port for the installed app, whatever profile it uses', () => {
    expect(preferredPort(GATEWAY_PORT, undefined, true, true)).toBe(GATEWAY_PORT)
  })
  it('keeps the fixed port for a dev run on its own dev profile', () => {
    expect(preferredPort(GATEWAY_PORT, undefined, false, false)).toBe(GATEWAY_PORT)
  })
  it('reads a throwaway profile from OFFGRID_USER_DATA', () => {
    expect(onIsolatedProfile({ OFFGRID_USER_DATA: '/tmp/profile' })).toBe(true)
    expect(onIsolatedProfile({ OFFGRID_USER_DATA: '' })).toBe(false)
    expect(onIsolatedProfile({})).toBe(false)
  })
})

describe('engineCanListen', () => {
  it('says yes to a free port and no to one in use', async () => {
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo
    expect(await engineCanListen(port)).toBe(false)
    await new Promise((resolve) => server.close(resolve))
    expect(await engineCanListen(port)).toBe(true)
  })

  it.runIf(process.platform === 'linux')(
    'says no to a port whose last connection closed a moment ago',
    async () => {
      const server = net.createServer((socket) => socket.end())
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as net.AddressInfo
      await new Promise((resolve) => net.connect(port, '127.0.0.1').resume().on('close', resolve))
      await new Promise((resolve) => server.close(resolve))
      expect(await isPortFree(port)).toBe(true)
      expect(await engineCanListen(port)).toBe(false)
    }
  )
})

describe('listenPastTaken: a port taken between the look and the listen', () => {
  const listenWith =
    (server: net.Server) =>
    (port: number): Promise<void> =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })

  it('goes on to the next free port, and gives up only when there is none', async () => {
    const holder = net.createServer()
    await listenWith(holder)(0)
    const held = (holder.address() as net.AddressInfo).port
    const server = net.createServer()
    try {
      await expect(
        listenPastTaken(held, listenWith(server), async () => null)
      ).rejects.toMatchObject({ code: 'EADDRINUSE' })

      const port = await listenPastTaken(held, listenWith(server), (from) => pickFreePort(from))
      expect(port).toBeGreaterThan(held)
      expect((server.address() as net.AddressInfo).port).toBe(port)
    } finally {
      server.close()
      holder.close()
    }
  })

  it('does not hide any other failure', async () => {
    const refused = Object.assign(new Error('not allowed'), { code: 'EACCES' })
    await expect(
      listenPastTaken(
        1,
        () => Promise.reject(refused),
        async () => 2
      )
    ).rejects.toBe(refused)
  })
})
