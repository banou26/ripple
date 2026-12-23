import * as fknNet from '@fkn/lib/net'
import * as fknDgram from '@fkn/lib/dgram'
import { offlineHost } from 'libtorrent-wasm'

const CLOSE_MS = 1_000

/** Any of FKN's servers. In FKN Desktop, a call that names none may leave over the person's own connection. */
export const FKN_SERVERS = { relay: {} }

type Emitter = { on: (event: string, listener: (...args: any[]) => void) => unknown }
type Connection = Emitter & { destroy: () => unknown }

/**
 * FKN's `net` and `dgram` for one engine worker. The relay keeps a socket until it is closed, also when its worker is
 * ended, so `close` comes first: it closes all that was opened here, a pending bind once it is answered, and resolves
 * when the relay has let go, or after a second. Sockets asked for afterwards carry nothing, since the engine reopens one
 * that closes under it.
 */
export const relaySockets = ({ net, dgram }: { net: any, dgram: any } = { net: fknNet, dgram: fknDgram }) => {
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
        () => { if (listening) socket.close(); else socket.on('listening', () => socket.close()) },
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
      connect: (options: object) => nothing ? nothing.net.connect() : connection(net.connect({ ...options, ...FKN_SERVERS })),
      createServer: () => {
        if (nothing) return nothing.net.createServer()
        const server = bound(net.createServer(FKN_SERVERS), 'listen')
        server.on('connection', connection)
        return server
      },
    },
    dgram: {
      createSocket: (type: string | object) => nothing ? nothing.dgram.createSocket()
        : bound(dgram.createSocket({ ...(typeof type === 'string' ? { type } : type), ...FKN_SERVERS }), 'bind'),
    },
    close: (): Promise<unknown> => {
      nothing ??= offlineHost()
      // one that throws must not keep the rest open
      for (const close of held.values()) try { close() } catch { /* it holds nothing */ }
      return Promise.race([Promise.all(held.keys()), new Promise((resolve) => setTimeout(resolve, CLOSE_MS))])
    },
  }
}

export type RelaySockets = ReturnType<typeof relaySockets>
