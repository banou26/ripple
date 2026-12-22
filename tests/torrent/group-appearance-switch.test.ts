// An account switch takes the last account's group pictures with it.
import { expect, it, vi } from 'vitest'

const store = vi.hoisted(() => new Map<string, unknown>())
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
}))
vi.stubGlobal('localStorage', { getItem: () => null })
const { GROUP_APPEARANCE_KEY, groupImageKey, takeGroupAppearance } = await import('../../src/torrent/group-appearance')

const HASH = '0123456789abcdef'
const PICTURE = 'ripple:thumb:' + groupImageKey('g1', HASH)

it.each([
  ['drops them as the sync switches accounts', 'two', true, false],
  ['drops them when the copy here is another account\'s', 'two', false, false],
  ['keeps the pictures of the account signed in', 'one', false, true],
])('%s', async (_name, account, fresh, stays) => {
  store.set(GROUP_APPEARANCE_KEY, { account: 'one', items: [{ id: 'g1', icon: { kind: 'image', hash: HASH }, updatedAt: 10 }] })
  store.set(PICTURE, 'a picture')
  await takeGroupAppearance(account, [], fresh)
  expect(store.has(PICTURE)).toBe(stays)
})
