import type { EngineClient } from './client'
import type { Generation, Transport, TransportHost } from './engine-protocol'

import {
  ASKS,
  BROADCAST_TYPES,
  CONTROL_CHANNEL,
  ENGINE_RESET,
  LEADER_SILENCE_MS,
  newGeneration,
  replyChannel,
} from './engine-protocol'

export const createChannelTransport = (host: TransportHost, clientId: string): Transport => {
  const control = new BroadcastChannel(CONTROL_CHANNEL)
  const replies = new BroadcastChannel(replyChannel(clientId))
  let gen: Generation | null = null
  let leaderUp = false
  let queued: any[] = []
  let silence: ReturnType<typeof setTimeout> | undefined
  let closed = false

  const say = (msg: any) => {
    if (closed) return
    try { control.postMessage({ to: 'leader', from: clientId, gen, msg }) }
    catch { /* gone */ }
  }

  const heardFromLeader = () => {
    clearTimeout(silence)
    silence = setTimeout(() => { leaderUp = false }, LEADER_SILENCE_MS)
  }

  const flush = () => {
    const pending = queued
    queued = []
    for (const held of pending) say(held)
  }

  // `ready` is sent once and never again, so any of these three proves what ready proves.
  const PROVES_READY = new Set(['ready', 'state', 'list'])

  const observe = (envelopeGen: Generation, msg: any) => {
    const changed = gen !== null && envelopeGen !== gen
    gen = envelopeGen
    if (changed) { leaderUp = false; host.message({ type: ENGINE_RESET }) }
    heardFromLeader()
    if (msg?.type === ENGINE_RESET) return
    if (!leaderUp && PROVES_READY.has(msg?.type)) { leaderUp = true; flush() }
    host.message(msg)
  }

  const onControl = ({ data }: MessageEvent) => {
    const env = data as { to?: string, gen?: Generation, msg?: any }
    // BroadcastChannel never delivers to the poster, so this only ever sees leader broadcasts.
    if (env?.to !== 'all' || !env.msg || !env.gen) return
    observe(env.gen, env.msg)
  }

  const onReply = ({ data }: MessageEvent) => {
    const env = data as { gen?: Generation, msg?: any }
    if (!env?.msg || !env.gen) return
    observe(env.gen, env.msg)
  }

  control.addEventListener('message', onControl)
  replies.addEventListener('message', onReply)

  say({ type: 'hello' })

  const onPageHide = () => say({ type: 'bye' })
  globalThis.addEventListener?.('pagehide', onPageHide)

  return {
    // The transfer list is dropped: BroadcastChannel takes none at all, so the payload is copied.
    post: (msg) => {
      if (!leaderUp) { queued.push(msg); return }
      say(msg)
    },
    // handed to whatever transport replaces this one, so a command held while no leader had spoken is
    // re-issued rather than dropped. Cleared as it is taken: it must never be delivered twice.
    pending: () => {
      const held = queued
      queued = []
      return held
    },
    destroy: () => {
      say({ type: 'bye' })
      closed = true
      clearTimeout(silence)
      globalThis.removeEventListener?.('pagehide', onPageHide)
      control.removeEventListener('message', onControl)
      replies.removeEventListener('message', onReply)
      control.close()
      replies.close()
    },
  }
}

export const serveFollowers = (client: EngineClient): () => void => {
  const control = new BroadcastChannel(CONTROL_CHANNEL)
  const followers = new Map<string, BroadcastChannel>()
  const followerReads = new Map<string, Map<unknown, AbortController>>()
  const gen = newGeneration()

  const broadcast = (msg: any) => {
    try { control.postMessage({ to: 'all', gen, msg }) } catch { /* closing */ }
  }

  const reply = (clientId: string, msg: any) => {
    // A lookup, never a create: a read finishing after its follower said goodbye would reopen the channel.
    const channel = followers.get(clientId)
    if (!channel) return
    try { channel.postMessage({ gen, msg }) } catch { /* follower went away */ }
  }

  const abortFollowerReads = (clientId: string) => {
    const active = followerReads.get(clientId)
    if (!active) return
    followerReads.delete(clientId)
    for (const controller of active.values()) controller.abort()
  }

  const drop = (clientId: string) => {
    abortFollowerReads(clientId)
    const channel = followers.get(clientId)
    if (!channel) return
    followers.delete(clientId)
    try { channel.close() } catch { /* already closed */ }
  }

  const onControl = ({ data }: MessageEvent) => {
    const env = data as { to?: string, from?: string, gen?: Generation | null, msg?: any }
    if (env?.to !== 'leader' || !env.from || !env.msg) return
    const from = env.from
    const msg = env.msg

    if (msg.type === 'bye') {
      drop(from)
      // The viewer ids that tab handed out are prefixed with the id it is saying goodbye under.
      client.sendRaw({ type: 'unwatch-owner', owner: from })
      return
    }

    // Any message, not hello alone: a follower says hello once, to whichever engine was serving then, and this one
    // may have started since, in this page or another.
    if (!followers.has(from)) followers.set(from, new BroadcastChannel(replyChannel(from)))

    if (msg.type === 'hello') {
      // an engine that ended told the tabs of that moment and says nothing more, while this page keeps its lock
      const ended = client.ended()
      if (ended) { reply(from, ended); return }
      // A follower has no generation yet, so hello is the one message accepted without one.
      // Saying ready before the session exists would release held commands into a worker that drops them.
      if (!client.started()) return
      reply(from, { type: 'ready' })
      const list = client.latestList()
      if (list) reply(from, { type: 'list', list })
      const state = client.latestState()
      // reachable and the session rate limits both ride the state message, so a follower that only
      // ever sees this replay would otherwise report no port at all rather than the leader's, and
      // draw its speed settings as unlimited while a limit is in force. This is SYNTHESIZED rather
      // than a replay of the real message, so every field the state carries has to be named here.
      if (state) {
        reply(from, {
          type: 'state',
          torrents: state,
          transport: client.latestTransport() ?? undefined,
          reachable: client.latestReachable() ?? undefined,
          inboundNow: client.latestInboundNow() ?? undefined,
          dhtNodes: client.latestDhtNodes() ?? undefined,
          rateLimits: client.latestRateLimits() ?? undefined,
        })
      }
      return
    }

    if (env.gen !== gen) return

    if (msg.type === 'read') {
      const controller = new AbortController()
      let active = followerReads.get(from)
      if (!active) followerReads.set(from, active = new Map())
      active.set(msg.id, controller)
      client
        .read(msg.handle, msg.fileIndex, msg.offset, msg.len, msg.prioritize, msg.viewer, controller.signal, msg.partial)
        .then((data) => { if (!controller.signal.aborted) reply(from, { type: 'read-result', id: msg.id, data }) })
        .catch((error) => { if (!controller.signal.aborted) reply(from, { type: 'read-error', id: msg.id, error: String(error?.message ?? error) }) })
        .finally(() => {
          const current = followerReads.get(from)
          if (current?.get(msg.id) === controller) {
            current.delete(msg.id)
            if (!current.size) followerReads.delete(from)
          }
        })
      return
    }

    if (msg.type === 'cancel-read') {
      const active = followerReads.get(from)
      const controller = active?.get(msg.id)
      if (controller) {
        active!.delete(msg.id)
        if (!active!.size) followerReads.delete(from)
        controller.abort()
      }
      return
    }

    if (ASKS.has(msg.type)) {
      client.ask(msg).then(
        (value) => reply(from, { type: 'answer', id: msg.id, value }),
        (error) => reply(from, { type: 'answer', id: msg.id, error: String(error?.message ?? error) }),
      )
      return
    }

    client.sendRaw(msg)
  }

  control.addEventListener('message', onControl)

  const offRaw = client.onRaw((msg) => {
    if (msg?.type && BROADCAST_TYPES.has(msg.type)) broadcast(msg)
  })

  // Tells tabs that were talking to a previous engine that it is gone, before this one says anything.
  broadcast({ type: ENGINE_RESET })

  return () => {
    offRaw()
    control.removeEventListener('message', onControl)
    for (const clientId of [...followers.keys()]) drop(clientId)
    for (const clientId of [...followerReads.keys()]) abortFollowerReads(clientId)
    try { control.close() } catch { /* already closed */ }
  }
}
