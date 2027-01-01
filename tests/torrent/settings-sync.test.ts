import { describe, expect, it, vi } from 'vitest'

import { dialogEnabled } from '../../src/torrent/add-options'
import {
  DEFAULT_SETTINGS,
  createSettingsSyncController,
  parseSettingsSync,
  resolveSettingsSync,
  type CloudReadResult,
  type SettingsValues,
  type StoredSettingsSync,
  type SyncedEntry,
} from '../../src/torrent/settings-sync'

const ACCT_A = 'a'.repeat(64)
const ACCT_B = 'b'.repeat(64)

const baseLocal = (overrides: Partial<SettingsValues> = {}): SettingsValues => ({
  ...DEFAULT_SETTINGS,
  ...overrides,
})

describe('parseSettingsSync', () => {
  it('parses valid known entries, drops malformed fields cleanly, and preserves unknown entries', () => {
    expect(parseSettingsSync(null)).toBeNull()
    expect(parseSettingsSync([])).toBeNull()
    expect(parseSettingsSync({})).toEqual({ entries: {}, extra: {} })

    const parsed = parseSettingsSync({
      vpn: { value: false, updatedAt: 100 },
      language: { value: 'ja', updatedAt: 200 },
      seedingPolicy: { value: { ratio: 1.5, minutes: 30 }, updatedAt: 300 },
      networkSettings: { value: { disableDht: true, disablePex: false }, updatedAt: 350 },
      rateLimits: { value: { down: 500_000, up: -1 }, updatedAt: 400 },
      playerVolume: { value: { volume: 1.5, muted: false }, updatedAt: 500 },
      listView: { value: 'table', updatedAt: -1 },
      dockHeight: { value: 420, updatedAt: 600 },
      futureSetting: { value: { enabled: true }, updatedAt: 700 },
    })

    expect(parsed).toEqual({
      entries: {
        vpn: { value: false, updatedAt: 100 },
        language: { value: 'ja', updatedAt: 200 },
        seedingPolicy: { value: { ratio: 1.5, minutes: 30 }, updatedAt: 300 },
        networkSettings: { value: { disableDht: true, disablePex: false }, updatedAt: 350 },
        dockHeight: { value: 420, updatedAt: 600 },
      },
      extra: {
        rateLimits: { value: { down: 500_000, up: -1 }, updatedAt: 400 },
        playerVolume: { value: { volume: 1.5, muted: false }, updatedAt: 500 },
        futureSetting: { value: { enabled: true }, updatedAt: 700 },
      },
    })
  })

  it('preserves unrecognized values for known keys in extra across older-client round-trips', () => {
    const parsed = parseSettingsSync({
      listFilter: { value: 'future-filter', updatedAt: 1_500 },
      listView: { value: 'compact-grid', updatedAt: 2_000 },
      addDialog: { value: true, updatedAt: 2_500 },
    })
    expect(parsed).toEqual({
      entries: {
        addDialog: { value: true, updatedAt: 2_500 },
      },
      extra: {
        listFilter: { value: 'future-filter', updatedAt: 1_500 },
        listView: { value: 'compact-grid', updatedAt: 2_000 },
      },
    })

    const merged = resolveSettingsSync({
      account: ACCT_A,
      local: baseLocal({ addDialog: true }),
      stored: undefined,
      remote: parsed!.entries,
      extra: parsed!.extra,
      now: 3_000,
    })
    expect(merged.cloudPayload).toEqual({
      addDialog: { value: true, updatedAt: 2_500 },
      listFilter: { value: 'future-filter', updatedAt: 1_500 },
      listView: { value: 'compact-grid', updatedAt: 2_000 },
    })
  })
})

describe('resolveSettingsSync', () => {
  // read as on while its default were off, an untouched device would send it to the account as the person's choice
  it('has the add question on where nobody chose, as the page reads it', () => {
    expect(DEFAULT_SETTINGS.addDialog).toBe(true)
    expect(dialogEnabled(() => null)).toBe(DEFAULT_SETTINGS.addDialog)
  })

  it('avoids noisy cloud writes for untouched default state', () => {
    const res = resolveSettingsSync({
      account: ACCT_A,
      local: baseLocal(),
      stored: undefined,
      remote: null,
      now: 500,
    })
    expect(res.apply).toEqual({})
    expect(res.writeCloud).toBe(false)
    expect(res.cloudPayload).toEqual({})
  })

  it('merges concurrent changes across independent keys without clobbering either side', () => {
    const res = resolveSettingsSync({
      account: ACCT_A,
      local: baseLocal({ vpn: false, language: 'es-419', addDialog: true }),
      stored: {
        account: ACCT_A,
        entries: {
          vpn: { value: false, updatedAt: 2_000 },
          addDialog: { value: true, updatedAt: 2_500 },
        },
      },
      remote: {
        vpn: { value: true, updatedAt: 1_000 },
        language: { value: 'ja', updatedAt: 3_000 },
        seedingPolicy: { value: { ratio: 1.5, minutes: null }, updatedAt: 3_500 },
      },
      extra: { futureKey: { value: 'keep-me', updatedAt: 99 } },
    })

    expect(res.writeCloud).toBe(true)
    expect(res.apply).toEqual({
      language: 'ja',
      seedingPolicy: { ratio: 1.5, minutes: null },
    })
    expect(res.cloudPayload).toEqual({
      vpn: { value: false, updatedAt: 2_000 },
      language: { value: 'ja', updatedAt: 3_000 },
      addDialog: { value: true, updatedAt: 2_500 },
      seedingPolicy: { value: { ratio: 1.5, minutes: null }, updatedAt: 3_500 },
      futureKey: { value: 'keep-me', updatedAt: 99 },
    })
  })

  it('breaks equal-timestamp conflicts safely (vpn prefers true, others prefer remote)', () => {
    const res = resolveSettingsSync({
      account: ACCT_A,
      local: baseLocal({ vpn: false, listView: 'table' }),
      stored: {
        account: ACCT_A,
        entries: {
          vpn: { value: false, updatedAt: 4_000 },
          listView: { value: 'table', updatedAt: 4_000 },
        },
      },
      remote: {
        vpn: { value: true, updatedAt: 4_000 },
        listView: { value: 'cards', updatedAt: 4_000 },
      },
    })
    expect(res.apply).toEqual({ vpn: true, listView: 'cards' })
    expect(res.writeCloud).toBe(false)
  })

  it('drops previous account settings on switch without leaking prior-account values', () => {
    const res = resolveSettingsSync({
      account: ACCT_B,
      local: baseLocal({ vpn: false, language: 'fr', seedingPolicy: { ratio: 2, minutes: null } }),
      stored: {
        account: ACCT_A,
        entries: {
          vpn: { value: false, updatedAt: 9_000 },
          language: { value: 'fr', updatedAt: 9_000 },
          seedingPolicy: { value: { ratio: 2, minutes: null }, updatedAt: 9_000 },
        },
      },
      remote: {
        language: { value: 'ja', updatedAt: 3_000 },
      },
    })
    expect(res.writeCloud).toBe(false)
    expect(res.apply).toEqual({
      vpn: true,
      language: 'ja',
      seedingPolicy: { ratio: null, minutes: null },
    })
    expect(res.record).toEqual({
      account: ACCT_B,
      entries: {
        vpn: { value: true, updatedAt: 0 },
        language: { value: 'ja', updatedAt: 3_000 },
      },
    })
  })
})

const makePartition = ({
  cloud,
  account,
  clock,
  readGate,
  writeGate,
  accountGate,
  storedGate,
  disk = { local: baseLocal() },
}: {
  cloud: { payload: Record<string, SyncedEntry> | null, state?: 'ok' | 'locked' | 'error' }
  account: { name: string | null, id?: string | null, available: boolean | null }
  clock: () => number
  readGate?: () => Promise<void>
  writeGate?: () => Promise<void>
  accountGate?: () => Promise<void>
  /** Between the read of the record and its answer. */
  storedGate?: () => Promise<void>
  /** What the browser keeps for the site, which its tabs share. */
  disk?: { local: SettingsValues, stored?: StoredSettingsSync }
}) => {
  const appliedPatches: Partial<SettingsValues>[] = []
  let readCalls = 0
  let writeCalls = 0

  const controller = createSettingsSyncController({
    vpnOffAvailable: () => true,
    readLocal: () => ({ ...disk.local }),
    applyLocal: async (patch) => {
      disk.local = { ...disk.local, ...patch }
      appliedPatches.push(patch)
    },
    accountInfo: async () => {
      if (accountGate) await accountGate()
      return account.name === null ? null : { id: account.id ?? null, name: account.name }
    },
    fsAvailable: async () => account.available,
    readCloud: async (): Promise<CloudReadResult> => {
      readCalls += 1
      if (readCalls > 10) throw new Error('sync loop exceeded 10 reads')
      if (readGate) await readGate()
      if (cloud.state === 'locked') return { kind: 'locked' }
      if (cloud.state === 'error') return { kind: 'error' }
      if (cloud.payload === null) return { kind: 'absent' }
      const parsed = parseSettingsSync(cloud.payload)
      if (!parsed) return { kind: 'absent' }
      return { kind: 'ok', parsed }
    },
    writeCloud: async (payload) => {
      writeCalls += 1
      if (writeGate) await writeGate()
      if (cloud.state === 'locked') return 'locked'
      cloud.payload = payload
      return 'ok'
    },
    readStored: async () => {
      const read = disk.stored
      if (storedGate) await storedGate()
      return read
    },
    writeStored: async (updater) => { disk.stored = updater(disk.stored) },
    tagAccount: async (name) => `tag:${name}`,
    now: clock,
  })

  const setSetting = async <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => {
    disk.local = { ...disk.local, [key]: value }
    return controller.recordChoice(key, value)
  }

  return {
    controller,
    setSetting,
    getLocal: () => disk.local,
    setLocal: (patch: Partial<SettingsValues>) => { disk.local = { ...disk.local, ...patch } },
    stored: () => disk.stored,
    appliedPatches,
    counts: () => ({ readCalls, writeCalls }),
  }
}

describe('createSettingsSyncController', () => {
  it('syncs every setting across standalone Ripple and Stub embed without losing concurrent edits', async () => {
    let tick = 1_000
    const cloud: { payload: Record<string, SyncedEntry> | null } = { payload: null }
    const sharedAccount = { name: 'alice', available: true }

    const ripple = makePartition({ cloud, account: sharedAccount, clock: () => ++tick })
    const stubEmbed = makePartition({ cloud, account: sharedAccount, clock: () => ++tick })

    expect(await ripple.controller.sync()).toBe('synced')
    expect(cloud.payload).toBeNull()

    // Stub toggles VPN off & audio normalization off; Ripple updates seedingPolicy & dockHeight
    expect(await stubEmbed.setSetting('vpn', false)).toBe('synced')
    expect(await stubEmbed.setSetting('normalizeVolume', false)).toBe('synced')
    expect(await ripple.setSetting('seedingPolicy', { ratio: 1.5, minutes: 30 })).toBe('synced')
    expect(await ripple.setSetting('networkSettings', { disableDht: true, disablePex: false })).toBe('synced')
    expect(await ripple.setSetting('dockHeight', 480)).toBe('synced')

    expect(await stubEmbed.controller.sync()).toBe('synced')
    expect(await ripple.controller.sync()).toBe('synced')
    expect(ripple.getLocal().vpn).toBe(true)
    expect(ripple.controller.currentPendingVpnOff()).toMatchObject({ account: `tag:${sharedAccount.name}` })
    await ripple.controller.confirmPendingVpnOff()

    expect(stubEmbed.getLocal()).toEqual(ripple.getLocal())
    expect(stubEmbed.getLocal().vpn).toBe(false)
    expect(stubEmbed.getLocal().normalizeVolume).toBe(false)
    expect(stubEmbed.getLocal().seedingPolicy).toEqual({ ratio: 1.5, minutes: 30 })
    expect(stubEmbed.getLocal().networkSettings).toEqual({ disableDht: true, disablePex: false })
    expect(stubEmbed.getLocal().dockHeight).toBe(480)
  })

  it('lets a mid-flight setting change beat a skewed remote clock for that key', async () => {
    let releaseRead!: () => void
    let gated = true
    let tick = 1_000
    const cloud: { payload: Record<string, SyncedEntry> | null } = {
      payload: { seedingPolicy: { value: { ratio: null, minutes: null }, updatedAt: 12_000 } },
    }
    const account = { name: 'alice', available: true }

    const part = makePartition({
      cloud,
      account,
      clock: () => ++tick,
      readGate: () => (gated ? (gated = false, new Promise<void>((resolve) => { releaseRead = resolve })) : Promise.resolve()),
    })

    const inFlightSync = part.controller.sync()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const editSync = part.setSetting('seedingPolicy', { ratio: 2, minutes: null })
    releaseRead()

    await inFlightSync
    await editSync

    expect(part.getLocal().seedingPolicy).toEqual({ ratio: 2, minutes: null })
    expect(cloud.payload?.seedingPolicy?.value).toEqual({ ratio: 2, minutes: null })
    expect(cloud.payload!.seedingPolicy!.updatedAt).toBeGreaterThan(12_000)
  })

  // a press on Table fell back to Cards (2026-12-26): the value is stored before its record, and a pass between the two undoes it
  it('keeps a choice made in one tab while a pass of another tab is on its way', async () => {
    let tick = 1_000
    const gate = () => {
      let open!: () => void
      const opened = new Promise<void>((resolve) => { open = resolve })
      return { wait: () => opened, open }
    }
    for (const slow of ['the account', 'the record']) {
      const cloud: { payload: Record<string, SyncedEntry> | null } = { payload: { listView: { value: 'cards', updatedAt: 900 } } }
      const account = { name: 'alice', available: true }
      const disk = { local: baseLocal() }
      const tabs = { cloud, account, disk, clock: () => ++tick }
      expect(await makePartition(tabs).controller.sync()).toBe('synced')
      const held = gate()
      if (slow === 'the account') {
        const choice = makePartition({ ...tabs, accountGate: held.wait }).setSetting('listView', 'table')
        await makePartition(tabs).controller.sync()
        held.open()
        await choice
      } else {
        const chosenIn = makePartition(tabs)
        chosenIn.setLocal({ listView: 'table' })
        const pass = makePartition({ ...tabs, storedGate: held.wait }).controller.sync()
        await new Promise((resolve) => setTimeout(resolve, 10))
        await chosenIn.controller.recordChoice('listView', 'table')
        held.open()
        await pass
      }
      expect([disk.local.listView, cloud.payload!.listView!.value], `${slow} is slow`).toEqual(['table', 'table'])
    }
  })

  it('converges without looping on account switch or local/IDB mismatch, and honors signed-out / locked states', async () => {
    let tick = 9_000
    const cloud: { payload: Record<string, SyncedEntry> | null, state?: 'ok' | 'locked' | 'error' } = { payload: null }
    const account: { name: string | null, available: boolean | null } = { name: null, available: false }
    const part = makePartition({ cloud, account, clock: () => ++tick })
    part.setLocal({ vpn: false })

    // Signed out: never reads/writes cloud
    expect(await part.controller.sync()).toBe('signed-out')
    expect(part.counts()).toEqual({ readCalls: 0, writeCalls: 0 })
    expect(part.getLocal().vpn).toBe(false)

    // Sign in to Alice -> signed-out unrecorded vpn=false does not overwrite Alice's default vpn=true
    account.name = 'alice'
    account.available = true
    expect(await part.controller.sync()).toBe('synced')
    expect(cloud.payload?.vpn).toBeUndefined()
    expect(part.getLocal().vpn).toBe(true)

    // Locked / error states bail cleanly
    cloud.state = 'locked'
    expect(await part.controller.sync()).toBe('locked')
    cloud.state = 'error'
    expect(await part.controller.sync()).toBe('retry')
    cloud.state = 'ok'

    // Switch to Bob with empty cloud -> converges cleanly without looping
    const readsBefore = part.counts().readCalls
    account.name = 'bob'
    cloud.payload = null
    part.controller.noteAccountSwitch()
    expect(await part.controller.sync()).toBe('synced')
    expect(part.counts().readCalls - readsBefore).toBeLessThanOrEqual(2)
    expect(part.getLocal().vpn).toBe(true)

    // Local mismatch against IDB & older cloud record converges without looping
    await part.setSetting('listView', 'table')
    const readsBeforeMismatch = part.counts().readCalls
    part.setLocal({ listView: 'cards' })
    cloud.payload = { listView: { value: 'table', updatedAt: 3_000 } }
    expect(await part.controller.sync()).toBe('synced')
    expect(part.counts().readCalls - readsBeforeMismatch).toBeLessThanOrEqual(2)
    expect(part.getLocal().listView).toBe('table')
  })

  it('tells two accounts with the same name apart, and knows a renamed one by its ID', async () => {
    let tick = 9_000
    const cloud: { payload: Record<string, SyncedEntry> | null } = { payload: null }
    const account = { name: 'alice', id: null as string | null, available: true as boolean | null }
    const part = makePartition({ cloud, account, clock: () => ++tick })
    await part.setSetting('language', 'fr')

    // chosen while FKN did not answer, before a browser that kept the name alone hears the ID
    account.available = null
    await part.setSetting('listView', 'table')
    Object.assign(account, { available: true, id: 'first' })
    expect(await part.controller.sync()).toBe('synced')
    expect(cloud.payload).toMatchObject({ language: { value: 'fr' }, listView: { value: 'table' } })

    account.available = null
    await part.setSetting('listView', 'cards')
    Object.assign(account, { available: true, name: 'alice again' })
    expect(await part.controller.sync()).toBe('synced')
    expect(part.getLocal(), 'the new name dropped a choice its account never got').toMatchObject({ language: 'fr', listView: 'cards' })

    // an answer without the ID says nothing of another account, and the ID stays known through it
    account.id = null
    expect(await part.controller.sync()).toBe('synced')
    expect(part.getLocal().language).toBe('fr')

    Object.assign(account, { id: 'second' })
    cloud.payload = null
    part.controller.noteAccountSwitch()
    expect(await part.controller.sync()).toBe('synced')
    expect(cloud.payload, 'the first account\'s settings went into the second one').toBeNull()
    expect(part.getLocal().language).toBe(baseLocal().language)
  })

  it('keeps the account\'s ID once FKN gives it, with nothing else to write', async () => {
    let tick = 9_000
    const account = { name: 'alice', id: null as string | null, available: true }
    const part = makePartition({ cloud: { payload: null }, account, clock: () => ++tick })
    await part.setSetting('language', 'fr')
    account.id = 'first'
    expect(await part.controller.sync()).toBe('synced')
    expect(part.stored()?.id).toBe('first')
  })

  it('lets an existing cloud entry overwrite an unrecorded local change', async () => {
    let tick = 1_000
    const cloud: { payload: Record<string, SyncedEntry> | null } = {
      payload: { rateLimits: { value: { down: 500_000, up: 100_000 }, updatedAt: 1_500 } },
    }
    const account = { name: 'alice', available: true }
    const part = makePartition({ cloud, account, clock: () => ++tick })

    await part.controller.sync()
    expect(part.getLocal().rateLimits).toEqual({ down: 500_000, up: 100_000 })

    // Mutate local storage without calling recordChoice -> next sync reverts to cloud
    part.setLocal({ rateLimits: { down: 0, up: 50_000 } })
    expect(await part.controller.sync()).toBe('synced')
    expect(part.getLocal().rateLimits).toEqual({ down: 500_000, up: 100_000 })
  })

  it('uploads a choice recorded during the final MAX_RERUNS attempt immediately', async () => {
    const gates: (() => void)[] = []
    let holdWrites = true
    let tick = 1_000
    const cloud: { payload: Record<string, SyncedEntry> | null } = { payload: null }
    const account = { name: 'alice', available: true }
    const part = makePartition({
      cloud,
      account,
      clock: () => ++tick,
      writeGate: () => (holdWrites ? new Promise<void>((resolve) => { gates.push(resolve) }) : Promise.resolve()),
    })

    // Attempt 1 enters writeCloud; p2 lands mid-write -> overtaken rerun -> Attempt 2
    const p1 = part.setSetting('vpn', false)
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    const p2 = part.setSetting('addDialog', true)
    await new Promise((resolve) => setTimeout(resolve, 10))
    gates.shift()!()

    // Attempt 2 enters writeCloud; p3 lands mid-write -> overtaken rerun -> Attempt 3 (MAX_RERUNS)
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    const p3 = part.setSetting('dockHeight', 400)
    await new Promise((resolve) => setTimeout(resolve, 10))
    gates.shift()!()

    // Attempt 3 enters writeCloud (final MAX_RERUNS iteration); p4 lands mid-write -> exits stale -> fresh follow-up sync
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    holdWrites = false
    const p4 = part.setSetting('listView', 'table')
    await new Promise((resolve) => setTimeout(resolve, 10))
    gates.shift()!()

    expect(await Promise.all([p1, p2, p3, p4])).toEqual(['synced', 'synced', 'synced', 'synced'])
    expect(cloud.payload?.listView?.value).toBe('table')
    expect(part.getLocal().listView).toBe('table')
  })

  it('keeps a post-switch choice made before the first sync while discarding other old-account entries', async () => {
    let tick = 1_000
    const cloud: { payload: Record<string, SyncedEntry> | null } = { payload: null }
    const account: { name: string | null, available: boolean | null } = { name: 'alice', available: true }
    const part = makePartition({ cloud, account, clock: () => ++tick })

    await part.setSetting('vpn', false)
    await part.setSetting('addDialog', true)
    await part.setSetting('listView', 'table')
    expect(cloud.payload?.vpn?.value).toBe(false)

    // Switch to Bob, and before Bob's first sync runs, change dockHeight locally
    account.name = 'bob'
    cloud.payload = { addDialog: { value: false, updatedAt: 2_000 } }
    part.controller.noteAccountSwitch()
    part.setLocal({ dockHeight: 420 })
    const outcome = await part.controller.recordChoice('dockHeight', 420)

    expect(outcome).toBe('synced')
    expect(part.getLocal().dockHeight).toBe(420)
    expect(cloud.payload?.dockHeight?.value).toBe(420)
    // Prior account's vpn=false and listView='table' were NOT leaked to Bob
    expect(part.getLocal().vpn).toBe(true)
    expect(part.getLocal().addDialog).toBe(false)
    expect(part.getLocal().listView).toBe('cards')
    expect(cloud.payload?.listView).toBeUndefined()
  })

  it('requires local confirmation before applying remote vpn=false and blocks signed-out vpn=false propagation on sign-in', async () => {
    let tick = 5_000
    const cloud: { payload: Record<string, SyncedEntry> | null } = {
      payload: { vpn: { value: true, updatedAt: 1_000 } },
    }
    const account: { name: string | null, available: boolean | null } = { name: null, available: false }
    const part = makePartition({ cloud, account, clock: () => ++tick })

    // User turns VPN off while signed out (`account: null` in IDB)
    await part.setSetting('vpn', false)
    expect(part.getLocal().vpn).toBe(false)
    expect(cloud.payload?.vpn).toEqual({ value: true, updatedAt: 1_000 })

    // Signing into an account with vpn=true must NOT overwrite cloud with signed-out vpn=false
    account.name = 'alice'
    account.available = true
    expect(await part.controller.sync()).toBe('synced')
    expect(cloud.payload?.vpn).toEqual({ value: true, updatedAt: 1_000 })
    expect(part.getLocal().vpn).toBe(true)

    // Remote device later sets vpn=false -> local stays on until explicitly confirmed
    cloud.payload = { vpn: { value: false, updatedAt: 8_000 } }
    expect(await part.controller.sync()).toBe('synced')
    expect(part.getLocal().vpn).toBe(true)
    expect(cloud.payload?.vpn).toEqual({ value: false, updatedAt: 8_000 })
  })
})
