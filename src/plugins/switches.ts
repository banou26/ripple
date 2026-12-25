import type { Button, Switch } from './contract'

import { useSyncExternalStore } from 'react'
import { del, get, update } from 'idb-keyval'

export const OFFERED_SWITCHES: readonly Switch[] = ['read', 'add', 'change', 'remove', 'files', 'folder', 'peers', 'network', 'serve']

/** A switch present was answered, on or off. Absent means never asked. */
export type Answers = Partial<Record<Switch, boolean>>
type Stored = Record<string, Answers>

export const SWITCHES_KEY = 'ripple:plugin-switches'
export const BUTTONS_KEY = 'ripple:plugin-buttons'
const CHANNEL = 'ripple:plugins'

export type KeptButtons = { name: string, installedAt: number, locales: Record<string, Button[]> }

export const storeKey = (uri: string) => 'ripple:plugin-store:' + uri

let shown: Stored | undefined
let buttons: Record<string, KeptButtons> | undefined
const listeners = new Set<() => void>()
let channel: BroadcastChannel | undefined

const reread = async () => {
  ;[shown, buttons] = await Promise.all([
    get<Stored>(SWITCHES_KEY).catch(() => undefined).then((held) => held ?? {}),
    get<Record<string, KeptButtons>>(BUTTONS_KEY).catch(() => undefined).then((held) => held ?? {}),
  ])
  for (const listener of listeners) listener()
}

const channelOf = () => {
  if (!channel) {
    channel = new BroadcastChannel(CHANNEL)
    channel.onmessage = () => { void reread() }
  }
  return channel
}

// a BroadcastChannel never delivers to the object that posted, so this tab's own change is read here
export const announce = async () => {
  channelOf().postMessage(null)
  await reread()
}

export const subscribeAnswers = (listener: () => void): (() => void) => {
  channelOf()
  listeners.add(listener)
  if (listeners.size === 1) void reread()
  return () => { listeners.delete(listener) }
}

export const useAnswers = (): Stored | undefined => useSyncExternalStore(subscribeAnswers, () => shown)

export const useKeptButtons = (): Record<string, KeptButtons> | undefined => useSyncExternalStore(subscribeAnswers, () => buttons)

export const keptButtons = async (uri: string): Promise<KeptButtons | undefined> =>
  (await get<Record<string, KeptButtons>>(BUTTONS_KEY).catch(() => undefined))?.[uri]

export const keepButtons = async (uri: string, kept: KeptButtons): Promise<void> => {
  await update<Record<string, KeptButtons>>(BUTTONS_KEY, (held) => ({ ...held, [uri]: kept }))
  await announce()
}

/** Read from storage on every call, never from what this tab last saw. */
export const answersOf = async (uri: string): Promise<Answers | undefined> =>
  (await get<Stored>(SWITCHES_KEY).catch(() => undefined))?.[uri]

export const isOn = async (uri: string, name: Switch): Promise<boolean> => (await answersOf(uri))?.[name] === true

export const answeredUris = async (): Promise<string[]> =>
  Object.keys((await get<Stored>(SWITCHES_KEY).catch(() => undefined)) ?? {})

export const anyPlugin = async (): Promise<boolean> => (await answeredUris()).length > 0

/** Every plugin this device keeps answers or buttons of. */
export const keptUris = async (): Promise<string[]> => {
  const held = await get<Record<string, KeptButtons>>(BUTTONS_KEY).catch(() => undefined)
  return [...new Set([...await answeredUris(), ...Object.keys(held ?? {})])]
}

export const answer = async (uri: string, answers: Answers): Promise<void> => {
  await update<Stored>(SWITCHES_KEY, (stored) => ({ ...stored, [uri]: { ...stored?.[uri], ...answers } }))
  await announce()
}

const without = <T>(uri: string) => (held: Record<string, T> | undefined) => {
  const { [uri]: _gone, ...rest } = held ?? {}
  return rest
}

export const forget = async (uri: string): Promise<void> => {
  await update<Stored>(SWITCHES_KEY, without(uri))
  await update<Record<string, KeptButtons>>(BUTTONS_KEY, without(uri))
  await del(storeKey(uri)).catch(() => {})
  await announce()
}
