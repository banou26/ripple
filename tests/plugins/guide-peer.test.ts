// The plugin in the guide's "Being a peer" (docs/plugins.md), which guide-peer.ts holds word for word.
import type { PluginTorrent, Ripple } from '../../src/plugins/contract'

import guide from '../../docs/plugins.md?raw'
import source from './guide-peer.ts?raw'

import { beforeEach, expect, it, vi } from 'vitest'

const relay = vi.hoisted(() => ({ fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>() }))
vi.mock('@fkn/lib/cloud', () => relay)

const { createPlugin } = await import('./guide-peer')

const TORRENT = { infoHash: 'a'.repeat(40) } as PluginTorrent
const plugin = () => createPlugin(Promise.resolve({ vpn: true, on: async () => () => {} } as unknown as Ripple))
beforeEach(() => { relay.fetch.mockReset() })

it('is the one the guide shows', () => {
  expect(guide).toContain('```ts\n' + source + '```')
})

it('leaves a torrent only when its server says that it lacks it', async () => {
  relay.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
  expect(await plugin().serve!(TORRENT)).toBeNull()
  for (const status of [200, 503]) {
    relay.fetch.mockResolvedValueOnce(new Response(null, { status }))
    expect(await plugin().serve!(TORRENT), String(status)).toEqual({ read: expect.any(Function) })
  }
  relay.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  expect(await plugin().serve!(TORRENT), 'no answer').toEqual({ read: expect.any(Function) })
})

it('reads the range it is asked for, and rejects while its server is busy', async () => {
  relay.fetch.mockResolvedValueOnce(new Response(null, { status: 200 }))
  const { read } = (await plugin().serve!(TORRENT))!
  const { signal } = new AbortController()
  relay.fetch.mockResolvedValueOnce(new Response(Uint8Array.of(1, 2, 3), { status: 206 }))
  expect(await read(4, 100, 3, { signal })).toEqual(Uint8Array.of(1, 2, 3))
  expect(relay.fetch).toHaveBeenLastCalledWith(`https://files.example.com/${TORRENT.infoHash}/4`, {
    headers: { authorization: 'Bearer 0123456789', range: 'bytes=100-102' }, signal,
  })
  relay.fetch.mockResolvedValueOnce(new Response('busy', { status: 503 }))
  await expect(read(4, 100, 3, { signal })).rejects.toThrow('The server answered 503')
})
