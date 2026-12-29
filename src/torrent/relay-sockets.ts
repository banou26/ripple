import * as fknNet from '@fkn/lib/net'
import * as fknDgram from '@fkn/lib/dgram'
import { lookup as fknLookup } from '@fkn/lib/dns'
import { offlineHost } from 'libtorrent-wasm'

const CLOSE_MS = 1_000
const ASK_AGAIN_MS = 60_000
const SEARCHING_MS = 5_000

/** Any of FKN's servers. In FKN Desktop, a call that names none may leave over the person's own connection. */
const FKN_SERVERS = { relay: {} }
/** The person's own connection, including a browser paired with FKN Desktop, and none of FKN's servers. */
const OWN_CONNECTION = { relay: { id: 'device' } }

type Host = { net: any, dgram: any, lookup: any }
const FKN: Host = { net: fknNet, dgram: fknDgram, lookup: fknLookup }

type Emitter = { on: (event: string, listener: (...args: any[]) => void) => unknown }
type Connection = Emitter & { destroy: () => unknown }

/**
 * FKN's `net`, `dgram` and `lookup` for one engine worker. The relay keeps a socket until it is closed, also when its
 * worker is ended. `close` cancels a pending TCP listen immediately. A UDP socket can only close once its bind
 * completes. Wait up to a second for the relay to let go. Sockets asked for afterwards carry nothing, since the engine
 * reopens one that closes under it.
 */
export const relaySockets = ({ net, dgram, lookup }: Host = FKN, way: { relay: object } = FKN_SERVERS) => {
  const held = new Map<Promise<void>, () => void>()
  let nothing: ReturnType<typeof offlineHost> | null = null

  const hold = (gone: Promise<void>, close: () => void) => {
    held.set(gone, close)
    void gone.then(() => held.delete(gone))
  }
  /** Held from the bind on: the engine makes sockets it never binds, which would never say they closed. */
  const bound = (socket: any, bind: 'bind' | 'listen') => {
    const ask = socket[bind]
    socket[bind] = (...args: unknown[]) => {
      let listening = false
      socket.on('listening', () => { listening = true })
      hold(
        new Promise((resolve) => {
          socket.on('close', resolve)
          // a bind the relay refused holds nothing there, and no close follows it
          socket.on('error', () => { if (!listening) resolve() })
        }),
        () => { if (bind === 'listen' || listening) socket.close(); else socket.on('listening', () => socket.close()) },
      )
      return ask.apply(socket, args)
    }
    return socket
  }
  const connection = <T extends Connection>(socket: T) => {
    hold(new Promise((resolve) => socket.on('close', resolve)), () => socket.destroy())
    return socket
  }

  return {
    net: {
      connect: (options: object) => nothing ? nothing.net.connect() : connection(net.connect({ ...options, ...way })),
      createServer: () => {
        if (nothing) return nothing.net.createServer()
        const server = bound(net.createServer(way), 'listen')
        server.on('connection', connection)
        return server
      },
    },
    dgram: {
      createSocket: (type: string | object) => nothing ? nothing.dgram.createSocket()
        : bound(dgram.createSocket({ ...(typeof type === 'string' ? { type } : type), ...way }), 'bind'),
    },
    /** The engine asks 1.1.1.1 itself where it is given none, from the person's own address. */
    lookup: (name: string, options?: object) => lookup(name, { ...options, ...way }),
    close: (): Promise<unknown> => {
      nothing ??= offlineHost()
      // one that throws must not keep the rest open
      for (const close of held.values()) try { close() } catch { /* it holds nothing */ }
      return Promise.race([Promise.all(held.keys()), new Promise((resolve) => setTimeout(resolve, CLOSE_MS))])
    },
  }
}

export type RelaySockets = ReturnType<typeof relaySockets>

/**
 * With the VPN off, only a successful UDP bind tells us the device connection is available.
 * Delay a refused bind before the engine tries again. Its retry also restarts peer discovery.
 */
export const ownSockets = (host: Host = FKN) => {
  const sockets = relaySockets(host, OWN_CONNECTION)
  const nothing = offlineHost()
  let refused = false, open = false, closed = false
  const pending = new Map<() => void, { after: number, timer: ReturnType<typeof setTimeout> }>()

  const createSocket = (type: string | object) => {
    const socket = sockets.dgram.createSocket(type)
    let up = false
    socket.on('listening', () => { up = open = true; refused = false })
    socket.on('close', () => { if (up) open = false })
    return {
      on: (event: string, listener: (...args: unknown[]) => void) => socket.on(event, event !== 'error' ? listener : (error: unknown) => {
        if (closed) return
        if (up) { listener(error); return }
        refused = true
        const retry = () => {
          clearTimeout(timer)
          pending.delete(retry)
          listener(error)
        }
        const timer = setTimeout(retry, ASK_AGAIN_MS)
        pending.set(retry, { after: Date.now() + SEARCHING_MS, timer })
      }),
      bind: (...args: unknown[]) => socket.bind(...args),
      // each datagram sent on a socket that was refused would be a rejection nobody hears
      send: (...args: unknown[]) => { if (up) socket.send(...args) },
      close: () => socket.close(),
      address: () => socket.address(),
    }
  }

  return {
    /** Whether the engine has the person's own connection now. */
    open: () => open,
    net: {
      connect: (options: object) => refused ? nothing.net.connect() : sockets.net.connect(options),
      // it takes no incoming ones
      createServer: () => nothing.net.createServer(),
    },
    dgram: { createSocket },
    lookup: async (name: string, options?: object) => refused ? undefined : sockets.lookup(name, options),
    /** The person can pick This computer while a download or magnet is already waiting. */
    retryWhileSearching: (now: number) => {
      for (const [retry, { after }] of pending) if (now >= after) retry()
    },
    close: () => {
      closed = true
      for (const { timer } of pending.values()) clearTimeout(timer)
      pending.clear()
      return sockets.close()
    },
  }
}
