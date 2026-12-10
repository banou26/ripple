import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockInstall = vi.fn()
const mockConnect = vi.fn()

vi.mock('@fkn/lib/packages', () => ({
  install: (...args: unknown[]) => mockInstall(...args),
  connect: (...args: unknown[]) => mockConnect(...args),
  onConnect: vi.fn(),
}))

import { connectPackage, RIPPLE_CLIENT_PATH, RIPPLE_PACKAGE, RIPPLE_PROTOCOL } from '../../src/sdk'

describe('connectPackage transport', () => {
  beforeEach(() => {
    mockInstall.mockReset()
    mockConnect.mockReset()
  })

  it('silently installs npm:@banou/ripple and connects on /client with ripple-client@1', async () => {
    const remote = { hello: async () => ({ protocol: 1, min: 1 }) }
    let settleClosed!: () => void
    const closed = new Promise<void>((resolve) => { settleClosed = resolve })
    const onClosed = vi.fn()

    mockInstall.mockResolvedValue({ uri: RIPPLE_PACKAGE, name: '@banou/ripple', version: '0.0.130', installedAt: 1 })
    mockConnect.mockResolvedValue({ remote, closed, port: {} })

    const transport = connectPackage()
    const hub = await transport(onClosed)

    expect(hub).toBe(remote)
    expect(mockInstall).toHaveBeenCalledWith(RIPPLE_PACKAGE, { noConfirm: true })
    expect(mockConnect).toHaveBeenCalledWith(RIPPLE_PACKAGE, {
      protocol: RIPPLE_PROTOCOL,
      path: RIPPLE_CLIENT_PATH,
      signal: undefined,
    })

    settleClosed()
    await closed
    await Promise.resolve()
    expect(onClosed).toHaveBeenCalledTimes(1)
  })

  it('rejects as unavailable when FKN install returns null', async () => {
    mockInstall.mockResolvedValue(null)
    await expect(connectPackage()()).rejects.toMatchObject({ code: 'unavailable' })
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('retries once with latest: true when a pinned older version rejects with timeout or unavailable', async () => {
    const remote = { hello: async () => ({ protocol: 1, min: 1 }) }
    mockInstall
      .mockResolvedValueOnce({ uri: RIPPLE_PACKAGE, name: '@banou/ripple', version: '0.0.129', installedAt: 1 })
      .mockResolvedValueOnce({ uri: RIPPLE_PACKAGE, name: '@banou/ripple', version: '0.0.130', installedAt: 2 })
    mockConnect
      .mockRejectedValueOnce(Object.assign(new Error('did not complete'), { code: 'timeout' }))
      .mockResolvedValueOnce({ remote, closed: new Promise(() => {}), port: {} })

    const hub = await connectPackage()()
    expect(hub).toBe(remote)
    expect(mockInstall).toHaveBeenNthCalledWith(2, RIPPLE_PACKAGE, { noConfirm: true, latest: true })
    expect(mockConnect).toHaveBeenCalledTimes(2)
  })

  it('does not loop if latest install stays on the same version', async () => {
    const timeoutErr = Object.assign(new Error('timeout'), { code: 'timeout' })
    mockInstall
      .mockResolvedValueOnce({ uri: RIPPLE_PACKAGE, name: '@banou/ripple', version: '0.0.130', installedAt: 1 })
      .mockResolvedValueOnce({ uri: RIPPLE_PACKAGE, name: '@banou/ripple', version: '0.0.130', installedAt: 1 })
    mockConnect.mockRejectedValueOnce(timeoutErr)

    await expect(connectPackage()()).rejects.toBe(timeoutErr)
    expect(mockConnect).toHaveBeenCalledTimes(1)
  })

  it('forwards the second clientSignal argument to connect and triggers abort on dispose', async () => {
    const remote = { hello: async () => ({ protocol: 1, min: 1 }) }
    mockInstall.mockResolvedValue({ uri: RIPPLE_PACKAGE, name: '@banou/ripple', version: '0.0.130', installedAt: 1 })
    mockConnect.mockResolvedValue({ remote, closed: new Promise(() => {}), port: {} })

    const ac = new AbortController()
    await connectPackage()(undefined, ac.signal)

    const callOpts = mockConnect.mock.calls[0]?.[1] as { signal?: AbortSignal }
    expect(callOpts?.signal).toBe(ac.signal)
    expect(callOpts?.signal?.aborted).toBe(false)
    ac.abort()
    expect(callOpts?.signal?.aborted).toBe(true)
  })
})
