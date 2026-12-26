import { delMany, get, set, setMany } from 'idb-keyval'
import { afterEach, expect, it } from 'vitest'

import { SYNC_ACCOUNT_KEY } from '../../src/torrent/constants'
import {
  currentGroupAppearance, GROUP_APPEARANCE_KEY, groupImageKey, subscribeGroupAppearance, takeGroupAppearance,
} from '../../src/torrent/group-appearance'
import { thumbnailKey } from '../../src/torrent/library'
import { LIST_ORDER_KEY, type StoredListOrder } from '../../src/torrent/list-order'
import { accountTag } from '../../src/torrent/synced-store'

const oldImage = '1111111111111111'
const sameImage = '2222222222222222'
const oldKey = thumbnailKey(groupImageKey('old', oldImage))
const sameKey = thumbnailKey(groupImageKey('shared', sameImage))

afterEach(async () => {
  localStorage.removeItem(SYNC_ACCOUNT_KEY)
  await delMany([LIST_ORDER_KEY, GROUP_APPEARANCE_KEY, oldKey, sameKey])
})

it('keeps concurrent edits to the top level and inside a group, and both tabs see both', async () => {
  const tab = (name: string): Promise<typeof import('../../src/torrent/list-order')> =>
    import(/* @vite-ignore */ `../../src/torrent/list-order.ts?tab=${name}`)
  const [left, right] = await Promise.all([tab('one'), tab('two')])
  expect(left.currentListOrder).not.toBe(right.currentListOrder)
  localStorage.setItem(SYNC_ACCOUNT_KEY, 'reader')
  const account = await accountTag('reader')
  await set(LIST_ORDER_KEY, { account, order: { updatedAt: 1, top: ['t:a'], groups: {} } } satisfies StoredListOrder)
  const top = () => left.currentListOrder().top
  const members = () => right.currentListOrder().groups.library?.members
  const offLeft = left.subscribeListOrder(() => {})
  const offRight = right.subscribeListOrder(() => {})
  try {
    await expect.poll(top).toEqual(['t:a'])
    await expect.poll(() => right.currentListOrder().top).toEqual(['t:a'])
    await Promise.all([
      right.saveListOrder({ top: ['g:library', 't:a'] }),
      left.saveListOrder({ groups: { library: { members: ['c', 'b'] } } }),
    ])
    await expect.poll(top).toEqual(['g:library', 't:a'])
    await expect.poll(members).toEqual(['c', 'b'])
    const stored = await get<StoredListOrder>(LIST_ORDER_KEY)
    expect(stored?.account).toBe(account)
    expect(left.currentListOrder()).toEqual(stored?.order)
    expect(right.currentListOrder()).toEqual(stored?.order)
  } finally {
    offLeft()
    offRight()
  }
})

it('drops the old group picture on an account switch while keeping one still in use', async () => {
  const image = (id: string, hash: string) => ({ id, icon: { kind: 'image', hash }, updatedAt: 1 })
  const shared = image('shared', sameImage)
  localStorage.setItem(SYNC_ACCOUNT_KEY, 'first')
  await setMany([
    [GROUP_APPEARANCE_KEY, { account: await accountTag('first'), items: [image('old', oldImage), shared] }],
    [oldKey, 'old cover'],
    [sameKey, 'shared cover'],
  ])
  const off = subscribeGroupAppearance(() => {})
  try {
    await expect.poll(() => currentGroupAppearance().size).toBe(2)
    localStorage.setItem(SYNC_ACCOUNT_KEY, 'second')
    const account = await accountTag('second')
    await takeGroupAppearance(account, [shared], true)
    expect([...currentGroupAppearance().keys()]).toEqual(['shared'])
    expect(await get(GROUP_APPEARANCE_KEY)).toEqual({ account, items: [shared] })
    expect(await get(oldKey)).toBeUndefined()
    expect(await get(sameKey)).toBe('shared cover')
  } finally {
    off()
  }
})
