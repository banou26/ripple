import { decodeYenc, type NzbFile, type YencDecoded } from './nzb'

export type NntpServerConfig = {
  host: string
  port: number
  username?: string
  password?: string
  tls?: boolean
  connections?: number
}

export type StoredNntpServer = Omit<NntpServerConfig, 'password' | 'tls'>

type NetLike = {
  connect: (options: { host: string, port: number }) => TcpSocket
}

type TcpSocket = {
  on: (event: string, listener: (...args: any[]) => void) => unknown
  write: (data: string | Uint8Array) => unknown
  destroy: (err?: Error) => unknown
}

const DEFAULT_PORT = 119
const DEFAULT_CONNECTIONS = 2
const MAX_CONNECTIONS = 4
const MAX_CACHED_SEGMENTS = 6
const REQUEST_TIMEOUT_MS = 30_000
const MAX_LINE_BYTES = 16 * 1024
const MAX_BODY_BYTES = 16 * 1024 * 1024
const CRLF = [0x0d, 0x0a]
const END_SEQ = [0x0d, 0x0a, 0x2e, 0x0d, 0x0a]
const MESSAGE_ID_RE = /^<[^\x00-\x20\x7f<>]+>$/

const hasControl = (value: string) => /[\x00-\x1f\x7f]/.test(value)

export const clampNntpConnections = (value: number | undefined): number => {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n < 1) return DEFAULT_CONNECTIONS
  return Math.min(MAX_CONNECTIONS, n)
}

export const sanitizeNntpServer = (cfg: NntpServerConfig): StoredNntpServer => ({
  host: cfg.host.trim(),
  port: Math.floor(Number(cfg.port)) || DEFAULT_PORT,
  ...(typeof cfg.username === 'string' && cfg.username.trim() ? { username: cfg.username.trim() } : {}),
  connections: clampNntpConnections(cfg.connections),
})

/** Rejects invalid fields and TLS requests explicitly instead of downgrading to plaintext. */
export const validateNntpConfig = (cfg: NntpServerConfig): string | null => {
  if (!cfg || typeof cfg !== 'object') return 'Enter a valid NNTP host'
  const host = typeof cfg.host === 'string' ? cfg.host.trim() : ''
  if (!host || /\s/.test(host) || hasControl(host)) return 'Enter a valid NNTP host'
  const port = Number(cfg.port)
  if (cfg.tls === true || port === 563) return 'NNTP TLS is not supported yet; use plain TCP (port 119)'
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'Enter a port between 1 and 65535'
  if (cfg.username !== undefined && (typeof cfg.username !== 'string' || hasControl(cfg.username))) return 'Invalid NNTP username'
  if (cfg.password !== undefined && (typeof cfg.password !== 'string' || hasControl(cfg.password))) return 'Invalid NNTP password'
  return null
}

const textDecoder = new TextDecoder('latin1')

const findSeq = (buf: Uint8Array, seq: readonly number[], from = 0): number => {
  outer: for (let i = Math.max(0, from); i <= buf.length - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) if (buf[i + j] !== seq[j]) continue outer
    return i
  }
  return -1
}

const toLatin1Bytes = (value: string): Uint8Array =>
  Uint8Array.from(value, (ch) => ch.charCodeAt(0) & 0xff)

class NntpConnection {
  private socket: TcpSocket
  private chunks: Uint8Array[] = []
  private chunkLen = 0
  private closed = false
  private waiter: (() => void) | null = null
  private failWaiter: ((err: Error) => void) | null = null
  private error: Error | null = null

  constructor(net: NetLike, private config: NntpServerConfig) {
    this.socket = net.connect({ host: config.host.trim(), port: Number(config.port) })
    this.socket.on('data', (chunk: Uint8Array | ArrayBuffer | string) => {
      const bytes = typeof chunk === 'string'
        ? toLatin1Bytes(chunk)
        : chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(chunk)
      if (bytes.length) {
        this.chunks.push(bytes)
        this.chunkLen += bytes.length
      }
      this.waiter?.()
    })
    const fail = (err?: unknown) => {
      if (this.closed) return
      this.closed = true
      this.error = err instanceof Error ? err : new Error(String(err ?? 'NNTP connection closed'))
      this.failWaiter?.(this.error)
      this.waiter = null
      this.failWaiter = null
    }
    this.socket.on('error', fail)
    this.socket.on('end', () => fail(new Error('NNTP connection ended')))
    this.socket.on('close', () => fail(new Error('NNTP connection closed')))
  }

  get isClosed() { return this.closed }

  private compact(): Uint8Array {
    if (this.chunks.length === 0) return new Uint8Array(0)
    if (this.chunks.length === 1) return this.chunks[0]!
    const merged = new Uint8Array(this.chunkLen)
    let off = 0
    for (const part of this.chunks) {
      merged.set(part, off)
      off += part.length
    }
    this.chunks = [merged]
    return merged
  }

  private consume(count: number, merged: Uint8Array) {
    if (count >= merged.length) {
      this.chunks = []
      this.chunkLen = 0
    } else {
      const rest = merged.subarray(count)
      this.chunks = [rest]
      this.chunkLen = rest.length
    }
  }

  private waitForData(signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(this.error ?? new Error('NNTP connection closed'))
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.waiter = null
        this.failWaiter = null
        reject(signal?.reason ?? new Error('Aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiter = () => {
        signal?.removeEventListener('abort', onAbort)
        this.waiter = null
        this.failWaiter = null
        resolve()
      }
      this.failWaiter = (err) => {
        signal?.removeEventListener('abort', onAbort)
        this.waiter = null
        this.failWaiter = null
        reject(err)
      }
    })
  }

  private async readLine(signal?: AbortSignal): Promise<string> {
    let scanFrom = 0
    for (;;) {
      if (this.chunkLen > MAX_LINE_BYTES) throw new Error('NNTP response line too large')
      const merged = this.compact()
      const idx = findSeq(merged, CRLF, scanFrom)
      if (idx >= 0) {
        const line = textDecoder.decode(merged.subarray(0, idx))
        this.consume(idx + 2, merged)
        return line
      }
      scanFrom = Math.max(0, merged.length - 1)
      await this.waitForData(signal)
    }
  }

  private async readBody(signal?: AbortSignal): Promise<Uint8Array> {
    let scanFrom = 0
    for (;;) {
      if (this.chunkLen > MAX_BODY_BYTES) throw new Error('NNTP article body too large')
      const merged = this.compact()
      if (merged.length >= 3 && merged[0] === 0x2e && merged[1] === 0x0d && merged[2] === 0x0a) {
        this.consume(3, merged)
        return new Uint8Array(0)
      }
      const idx = findSeq(merged, END_SEQ, scanFrom)
      if (idx >= 0) {
        const body = merged.slice(0, idx + 2)
        this.consume(idx + 5, merged)
        return body
      }
      scanFrom = Math.max(0, merged.length - (END_SEQ.length - 1))
      await this.waitForData(signal)
    }
  }

  private send(line: string) {
    if (this.closed) throw this.error ?? new Error('NNTP connection closed')
    this.socket.write(line + '\r\n')
  }

  async open(signal?: AbortSignal): Promise<void> {
    const greeting = await this.readLine(signal)
    const code = Number(greeting.slice(0, 3))
    if (code !== 200 && code !== 201) throw new Error(`NNTP greeting failed: ${greeting}`)
    if (this.config.username?.trim()) {
      this.send(`AUTHINFO USER ${this.config.username.trim()}`)
      const userReply = await this.readLine(signal)
      const userCode = Number(userReply.slice(0, 3))
      if (userCode === 381) {
        this.send(`AUTHINFO PASS ${this.config.password ?? ''}`)
        const passReply = await this.readLine(signal)
        if (!passReply.startsWith('281')) throw new Error(`NNTP auth failed: ${passReply}`)
      } else if (userCode !== 281) {
        throw new Error(`NNTP auth failed: ${userReply}`)
      }
    }
  }

  async fetchBody(messageId: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
    const id = messageId.startsWith('<') ? messageId : `<${messageId}>`
    if (!MESSAGE_ID_RE.test(id)) throw new Error('Invalid NNTP message ID')
    this.send(`BODY ${id}`)
    const reply = await this.readLine(signal)
    const code = Number(reply.slice(0, 3))
    if (code === 430) return undefined
    if (code !== 222) throw new Error(`NNTP BODY failed: ${reply}`)
    return this.readBody(signal)
  }

  close() {
    if (this.closed) return
    try { this.socket.write('QUIT\r\n') } catch { /* closing */ }
    this.closed = true
    this.failWaiter?.(new Error('NNTP connection closed'))
    this.waiter = null
    this.failWaiter = null
    try { this.socket.destroy() } catch { /* closing */ }
  }
}

export class NntpPool {
  private idle: NntpConnection[] = []
  private all = new Set<NntpConnection>()
  private waiters: { resolve: (conn: NntpConnection) => void, reject: (err: Error) => void }[] = []
  private maxConns: number
  private closed = false

  constructor(private net: NetLike, private config: NntpServerConfig) {
    this.maxConns = clampNntpConnections(config.connections)
  }

  private async acquire(signal: AbortSignal): Promise<NntpConnection> {
    if (this.closed) throw new Error('NNTP pool closed')
    while (this.idle.length) {
      const conn = this.idle.pop()!
      if (!conn.isClosed) return conn
      this.all.delete(conn)
    }
    if (this.all.size < this.maxConns) {
      const conn = new NntpConnection(this.net, this.config)
      this.all.add(conn)
      try {
        await conn.open(signal)
        return conn
      } catch (err) {
        this.all.delete(conn)
        conn.close()
        throw err
      }
    }
    return new Promise<NntpConnection>((resolve, reject) => {
      const waiter = {
        resolve: (conn: NntpConnection) => {
          signal.removeEventListener('abort', onAbort)
          resolve(conn)
        },
        reject: (err: Error) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      }
      const onAbort = () => {
        const i = this.waiters.indexOf(waiter)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  private release(conn: NntpConnection) {
    if (this.closed || conn.isClosed) {
      this.all.delete(conn)
      conn.close()
      return
    }
    const next = this.waiters.shift()
    if (next) next.resolve(conn)
    else this.idle.push(conn)
  }

  async fetchBody(messageId: string, outerSignal?: AbortSignal): Promise<Uint8Array | undefined> {
    if (this.closed) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('NNTP request timed out')), REQUEST_TIMEOUT_MS)
    const onOuter = () => controller.abort(outerSignal?.reason)
    outerSignal?.addEventListener('abort', onOuter, { once: true })
    let conn: NntpConnection | undefined
    try {
      conn = await this.acquire(controller.signal)
      return await conn.fetchBody(messageId, controller.signal)
    } catch {
      if (conn) { this.all.delete(conn); conn.close(); conn = undefined }
      return undefined
    } finally {
      clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onOuter)
      if (conn) this.release(conn)
    }
  }

  close() {
    this.closed = true
    const err = new Error('NNTP pool closed')
    const waiting = this.waiters.splice(0)
    for (const waiter of waiting) waiter.reject(err)
    for (const conn of this.all) conn.close()
    this.all.clear()
    this.idle.length = 0
  }
}

export const createNzbReader = (file: NzbFile, pool: NntpPool) => {
  const cache = new Map<number, YencDecoded>()
  const inFlight = new Map<number, Promise<YencDecoded | undefined>>()
  const ranges = new Map<number, { start: number, end: number }>()
  let estimatedPartSize = 0

  const fetchSegment = (index: number): Promise<YencDecoded | undefined> => {
    const cached = cache.get(index)
    if (cached) {
      cache.delete(index)
      cache.set(index, cached)
      return Promise.resolve(cached)
    }
    const pending = inFlight.get(index)
    if (pending) return pending
    const seg = file.segments[index]
    if (!seg) return Promise.resolve(undefined)

    const job = (async (): Promise<YencDecoded | undefined> => {
      const body = await pool.fetchBody(seg.messageId)
      if (!body) return undefined
      let decoded: YencDecoded
      try {
        decoded = decodeYenc(body)
      } catch {
        return undefined
      }
      if (!decoded.crcOk || !decoded.data.length) return undefined
      if (decoded.begin !== undefined && decoded.end !== undefined) {
        const start = decoded.begin - 1
        ranges.set(index, { start, end: start + decoded.data.length })
        if (!estimatedPartSize) estimatedPartSize = Math.max(1, decoded.data.length)
      } else if (file.segments.length === 1) {
        ranges.set(index, { start: 0, end: decoded.data.length })
        estimatedPartSize = decoded.data.length
      }
      if (cache.size >= MAX_CACHED_SEGMENTS) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(index, decoded)
      return decoded
    })().finally(() => { inFlight.delete(index) })

    inFlight.set(index, job)
    return job
  }

  const findSegmentIndex = async (offset: number, signal: AbortSignal): Promise<{ idx: number, seg: YencDecoded } | undefined> => {
    const count = file.segments.length
    for (const [idx, range] of ranges) {
      if (offset >= range.start && offset < range.end) {
        if (signal.aborted) return undefined
        const seg = await fetchSegment(idx)
        if (seg) return { idx, seg }
      }
    }
    let idx = estimatedPartSize > 0
      ? Math.max(0, Math.min(count - 1, Math.floor(offset / estimatedPartSize)))
      : 0
    const tried = new Set<number>()
    const maxProbes = Math.min(count, 32)
    for (let probe = 0; probe < maxProbes; probe++) {
      if (signal.aborted) return undefined
      while (tried.has(idx) && idx + 1 < count) idx++
      if (tried.has(idx)) {
        idx = -1
        for (let i = 0; i < count; i++) if (!tried.has(i)) { idx = i; break }
        if (idx < 0) return undefined
      }
      tried.add(idx)
      const seg = await fetchSegment(idx)
      if (!seg) {
        idx = Math.min(count - 1, idx + 1)
        continue
      }
      const range = ranges.get(idx) ?? { start: idx * Math.max(1, seg.data.length), end: idx * Math.max(1, seg.data.length) + seg.data.length }
      if (offset >= range.start && offset < range.end) return { idx, seg }
      if (range.end <= offset) idx = Math.min(count - 1, idx + 1)
      else idx = Math.max(0, idx - 1)
    }
    return undefined
  }

  return async (offset: number, length: number, signal: AbortSignal): Promise<Uint8Array | undefined> => {
    if (!file.segments.length || length <= 0) return new Uint8Array(0)
    const out = new Uint8Array(length)
    const endOffset = offset + length
    let cursor = offset
    while (cursor < endOffset) {
      if (signal.aborted) return undefined
      const found = await findSegmentIndex(cursor, signal)
      if (!found) return undefined
      const { idx, seg } = found
      const segStart = ranges.get(idx)?.start ?? (seg.begin !== undefined ? seg.begin - 1 : idx * seg.data.length)
      const segEnd = segStart + seg.data.length
      const copyTo = Math.min(endOffset, segEnd)
      if (copyTo <= cursor) return undefined
      out.set(seg.data.subarray(cursor - segStart, copyTo - segStart), cursor - offset)
      cursor = copyTo
    }
    return out
  }
}
