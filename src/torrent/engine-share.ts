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

  // `ready` is sent once, so a tab that came later has to take any of these for it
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
    // a BroadcastChannel never delivers to its poster, so these are the leader's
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
    // BroadcastChannel takes no transfer list, so the payload is copied
    post: (msg) => {
      if (!leaderUp) { queued.push(msg); return }
      say(msg)
    },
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
    // never created here: a read that ends after its follower left would open the channel again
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
      // that tab's viewer ids start with its client id
      client.sendRaw({ type: 'unwatch-owner', owner: from })
      return
    }

    // on any message: a follower says hello once, and this engine may have started since
    if (!followers.has(from)) followers.set(from, new BroadcastChannel(replyChannel(from)))

    if (msg.type === 'hello') {
      // an engine that ended told the tabs of that moment and says nothing more, while this page keeps its lock
      const ended = client.ended()
      if (ended) { reply(from, ended); return }
      // Hello comes without a generation. No ready before the session exists: it would release held commands into a
      // worker that drops them.
      if (!client.started()) return
      reply(from, { type: 'ready' })
      const list = client.latestList()
      if (list) reply(from, { type: 'list', list })
      const state = client.latestState()
      // built here and not a replay, so every field the state carries has to be named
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

  broadcast({ type: ENGINE_RESET })

  return () => {
    offRaw()
    control.removeEventListener('message', onControl)
    for (const clientId of [...followers.keys()]) drop(clientId)
    for (const clientId of [...followerReads.keys()]) abortFollowerReads(clientId)
    try { control.close() } catch { /* already closed */ }
  }
}
