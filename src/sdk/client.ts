import type { RippleError } from './errors'
import { isRippleError, rippleError } from './errors'
import type {
  RippleFileInfo, RippleHub, RippleTorrentStatus, RpcResult, TorrentSource, WireAddResult,
} from './protocol'
import { CLIENT_DEFAULT_CHUNK_BYTES, CLIENT_MAX_READ_BYTES, negotiate } from './protocol'

/** Transport adapter opening a `ripple-client@1` session to Ripple. */
export type RippleConnect = (onClosed?: () => void, signal?: AbortSignal) => Promise<RippleHub>

/** Options passed to `ripple.add()`. */
export type AddTorrentOptions = {
  /** Engine file indices to download, or `[]` to fetch metadata without downloading payload. */
  files?: number[]
  /** Prioritize pieces strictly in order with playback deadlines. Defaults to `false`. */
  sequential?: boolean
  /** Aborts adding and releases any partially staged torrent handle. */
  signal?: AbortSignal
}

/** Options passed when awaiting torrent metadata or file handles. */
export type WaitOptions = {
  signal?: AbortSignal
}

/** Options passed to `file.read()`. */
export type ReadOptions = {
  signal?: AbortSignal
  /** Whether unread pieces should be prioritized for this range. Defaults to `true`. */
  prioritize?: boolean
  /** Skip per-piece deadlines when reading in bulk. Defaults to `false`. */
  bulk?: boolean
}

/** Options passed to `file.stream()`. */
export type StreamOptions = {
  /** Inclusive start byte offset. Defaults to `0`. */
  start?: number
  /** Exclusive end byte offset. Defaults to `file.size`. */
  end?: number
  /** Bytes pulled per RPC read, capped at `CLIENT_MAX_READ_BYTES`. Defaults to 1 MiB. */
  chunkSize?: number
  signal?: AbortSignal
  /** Whether unread pieces should be prioritized while streaming. Defaults to `true`. */
  prioritize?: boolean
  /** Skip per-piece deadlines when streaming sequentially. Defaults to `false`. */
  bulk?: boolean
}

/** Options passed to whole-file helpers (`arrayBuffer`, `blob`, `file`). */
export type FileDataOptions = {
  signal?: AbortSignal
  /** Bytes fetched per RPC read, capped at `CLIENT_MAX_READ_BYTES`. */
  chunkSize?: number
}

/** One non-pad file inside a caller-owned temporary torrent, with range and whole-file readers. */
export type RippleFile = RippleFileInfo & {
  /** Reads up to `length` bytes starting at `offset` (clamped at EOF). */
  read: (offset: number, length: number, options?: ReadOptions) => Promise<Uint8Array>
  /** Streams all bytes or an explicit `[start, end)` byte range as a `ReadableStream<Uint8Array>`. */
  stream: (options?: StreamOptions) => ReadableStream<Uint8Array>
  /** Reads the entire file into memory as an `ArrayBuffer`. */
  arrayBuffer: (options?: FileDataOptions) => Promise<ArrayBuffer>
  /** Reads the entire file into memory as a `Blob`. */
  blob: (options?: FileDataOptions & { type?: string }) => Promise<Blob>
  /** Reads the entire file into memory as a `File` carrying `file.name`. */
  file: (options?: FileDataOptions & { type?: string, lastModified?: number }) => Promise<File>
}

export type OptionalAsyncDispose<S = SymbolConstructor> =
  S extends { readonly asyncDispose: infer K extends symbol }
    ? { readonly [P in K]: () => Promise<void> }
    : unknown

const ASYNC_DISPOSE = (
  (Symbol as { asyncDispose?: symbol }).asyncDispose ?? Symbol.for('Symbol.asyncDispose')
) as typeof Symbol.asyncDispose

/** Caller-scoped handle to a temporary torrent added over this SDK session. */
export type RippleTorrent = {
  readonly infoHash: string
  readonly released: boolean
  /** Fetches the latest torrent status snapshot. */
  status: () => Promise<RippleTorrentStatus>
  /** Resolves once the torrent's file list and piece metadata are available. */
  waitForMetadata: (options?: WaitOptions) => Promise<RippleTorrentStatus>
  /** Returns content file handles once metadata is ready. */
  files: (options?: WaitOptions) => Promise<RippleFile[]>
  /** Looks up a content file by engine index, full torrent path, or unique basename. */
  file: (indexOrPath: number | string, options?: WaitOptions) => Promise<RippleFile>
  /** Changes which file indices are downloaded for this handle (`null` selects all content files). */
  selectFiles: (indices: number[] | null) => Promise<RippleTorrentStatus>
  /** Subscribes to status updates for this handle and returns an unsubscribe function. */
  onProgress: (listener: (status: RippleTorrentStatus) => void) => () => void
  /**
   * Waits until all selected files (or the explicit `files` indices) finish downloading. Rejects with `storage-full`
   * when they do not fit in the room this browser gives.
   */
  waitForComplete: (options?: { files?: number[], signal?: AbortSignal }) => Promise<RippleTorrentStatus>
  /** Releases this handle's viewers, subscriptions, and in-flight reads cleanly. */
  release: () => Promise<void>
} & OptionalAsyncDispose

/** Third-party Ripple client session. */
export type RippleClient = {
  /** Checks whether the Ripple package host is reachable and speaks a compatible protocol version. */
  available: () => Promise<'ready' | 'unavailable' | 'outdated'>
  /** Adds a magnet or `.torrent` temporarily and returns a caller-scoped {@link RippleTorrent} handle. */
  add: (source: TorrentSource, options?: AddTorrentOptions) => Promise<RippleTorrent>
  /** Releases every open torrent handle created by this client instance. */
  dispose: () => Promise<void>
} & OptionalAsyncDispose

const unwrap = <T>(res: RpcResult<T>): T => {
  if (!res.ok) throw rippleError(res.code, res.message)
  return res.value
}

const toError = (err: unknown, fallback: string) =>
  isRippleError(err) ? err : rippleError('unavailable', err instanceof Error ? err.message : fallback)

const toStrictArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

const dedupeFileIndices = (indices: readonly number[]): number[] => {
  const out: number[] = []
  const seen = new Set<number>()
  for (const item of indices) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) {
      throw rippleError('invalid', 'file indices must be non-negative integers')
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

type ManagedEntry = {
  onDisconnect: () => void
  release: () => Promise<void>
}

/** Creates an isolated Ripple client over a caller-supplied transport (such as `connectPackage()`). */
export const createRipple = (connect: RippleConnect): RippleClient => {
  let hub: RippleHub | null = null
  let connecting: Promise<RippleHub> | null = null
  let connAbort: AbortController | null = null
  let outdated = false
  let disposed = false
  const entries = new Set<ManagedEntry>()
  const clientDisconnectWaiters = new Set<() => void>()
  const clientDisposeWaiters = new Set<() => void>()

  const dropHub = (target: RippleHub) => {
    if (hub === target) {
      hub = null
      connAbort = null
    }
    for (const wake of [...clientDisconnectWaiters]) wake()
    clientDisconnectWaiters.clear()
    for (const entry of [...entries]) entry.onDisconnect()
  }

  const ensure = async (): Promise<RippleHub> => {
    if (disposed) throw rippleError('disposed', 'ripple: client has been disposed')
    if (outdated) throw rippleError('outdated', 'ripple: client SDK is older than the installed Ripple package')
    if (hub) return hub
    if (connecting) return connecting

    const pending = (async () => {
      let closedBeforeReady = false
      let activeHub: RippleHub | null = null
      let dropOnce = false
      const abort = new AbortController()
      try {
        const connected = await connect(() => {
          closedBeforeReady = true
          if (!activeHub || dropOnce) return
          dropOnce = true
          dropHub(activeHub)
        }, abort.signal)
        if (closedBeforeReady) {
          throw rippleError('unavailable', 'ripple: connection to Ripple closed')
        }
        const negotiation = negotiate(await connected.hello())
        if (closedBeforeReady) {
          throw rippleError('unavailable', 'ripple: connection to Ripple closed')
        }
        if (!negotiation.usable) {
          outdated = true
          throw rippleError('outdated', 'ripple: client SDK is older than the installed Ripple package')
        }
        if (disposed) throw rippleError('disposed', 'ripple: client has been disposed')
        activeHub = connected
        hub = connected
        connAbort = abort
        return connected
      } catch (err) {
        abort.abort()
        throw err
      }
    })()

    connecting = pending
    try {
      return await pending
    } catch (err) {
      throw toError(err, 'ripple: could not connect to Ripple')
    } finally {
      if (connecting === pending) connecting = null
    }
  }

  const makeTorrent = (via: RippleHub, initial: WireAddResult): RippleTorrent => {
    let released = false
    let disconnected = false
    let cachedStatus = initial.status
    const listeners = new Set<(status: RippleTorrentStatus) => void>()
    const disconnectWaiters = new Set<() => void>()
    const releaseWaiters = new Set<() => void>()
    const subscribeErrorWaiters = new Set<(err: RippleError) => void>()
    const activeReads = new Set<() => void>()
    let remoteSubId: string | null = null
    let subPromise: Promise<void> | null = null

    const isUnavailable = () => disconnected || hub !== via

    const requireActive = () => {
      if (released) throw rippleError('disposed', 'ripple: torrent handle has been released')
      if (isUnavailable()) throw rippleError('unavailable', 'ripple: connection to Ripple closed')
    }

    const runRpc = async <T>(call: () => Promise<RpcResult<T>>): Promise<T> => {
      requireActive()
      let onReleaseWaiter: (() => void) | undefined
      let onDisconnectWaiter: (() => void) | undefined
      try {
        const rpc = call()
        void rpc.catch(() => {})
        const interrupt = new Promise<never>((_, reject) => {
          onReleaseWaiter = () => reject(rippleError('disposed', 'ripple: torrent handle has been released'))
          onDisconnectWaiter = () => reject(rippleError('unavailable', 'ripple: connection to Ripple closed'))
          releaseWaiters.add(onReleaseWaiter)
          disconnectWaiters.add(onDisconnectWaiter)
        })
        const res = await Promise.race([rpc, interrupt])
        requireActive()
        return unwrap(res)
      } catch (err) {
        if (released) throw rippleError('disposed', 'ripple: torrent handle has been released')
        if (isUnavailable()) throw rippleError('unavailable', 'ripple: connection to Ripple closed')
        throw toError(err, 'ripple: RPC call failed')
      } finally {
        if (onReleaseWaiter) releaseWaiters.delete(onReleaseWaiter)
        if (onDisconnectWaiter) disconnectWaiters.delete(onDisconnectWaiter)
      }
    }

    const notifySubscribeError = (err: RippleError) => {
      for (const waiter of [...subscribeErrorWaiters]) waiter(err)
    }

    const ensureSubscribed = () => {
      if (released || isUnavailable() || remoteSubId !== null || subPromise !== null || listeners.size === 0) return
      let retryAfterSettle = false
      const current = via.subscribe(initial.handleId, (next) => {
        if (released) return
        cachedStatus = next
        for (const listener of [...listeners]) {
          try {
            listener(next)
          } catch {}
        }
      }).then((res) => {
        if (!res.ok) {
          notifySubscribeError(rippleError(res.code, res.message))
          return
        }
        if (released || isUnavailable() || listeners.size === 0) {
          void via.unsubscribe(res.value).catch(() => {})
          retryAfterSettle = !released && !isUnavailable()
          return
        }
        remoteSubId = res.value
      }, (rawErr: unknown) => {
        notifySubscribeError(toError(rawErr, 'ripple: subscribe failed'))
      }).finally(() => {
        if (subPromise === current) subPromise = null
        if (retryAfterSettle && listeners.size > 0) ensureSubscribed()
      })
      subPromise = current
    }

    const maybeUnsubscribe = () => {
      if (listeners.size > 0 || remoteSubId === null) return
      const id = remoteSubId
      remoteSubId = null
      void via.unsubscribe(id).catch(() => {})
    }

    const onProgress = (listener: (status: RippleTorrentStatus) => void): (() => void) => {
      if (released) return () => {}
      listeners.add(listener)
      ensureSubscribed()
      return () => {
        listeners.delete(listener)
        maybeUnsubscribe()
      }
    }

    const status = async (): Promise<RippleTorrentStatus> => {
      const next = await runRpc(() => via.status(initial.handleId))
      cachedStatus = next
      return next
    }

    const readChunk = async (
      fileIndex: number,
      offset: number,
      length: number,
      options?: { signal?: AbortSignal, prioritize?: boolean, bulk?: boolean },
    ): Promise<Uint8Array> => {
      requireActive()
      if (options?.signal?.aborted) throw rippleError('aborted', 'ripple: read aborted')
      const readId = crypto.randomUUID()
      const cancel = () => { void via.cancelRead(readId).catch(() => {}) }
      activeReads.add(cancel)
      options?.signal?.addEventListener('abort', cancel, { once: true })
      let onReleaseWaiter: (() => void) | undefined
      let onDisconnectWaiter: (() => void) | undefined
      try {
        const rpcRead = via.read(initial.handleId, fileIndex, offset, length, {
          readId,
          prioritize: options?.prioritize,
          bulk: options?.bulk,
        })
        void rpcRead.catch(() => {})
        const interrupt = new Promise<never>((_, reject) => {
          onReleaseWaiter = () => reject(rippleError('disposed', 'ripple: torrent handle has been released'))
          onDisconnectWaiter = () => reject(rippleError('unavailable', 'ripple: connection to Ripple closed'))
          releaseWaiters.add(onReleaseWaiter)
          disconnectWaiters.add(onDisconnectWaiter)
        })
        const res = await Promise.race([rpcRead, interrupt])
        if (options?.signal?.aborted) throw rippleError('aborted', 'ripple: read aborted')
        requireActive()
        return unwrap(res)
      } catch (err) {
        if (options?.signal?.aborted) throw rippleError('aborted', 'ripple: read aborted')
        if (released) throw rippleError('disposed', 'ripple: torrent handle has been released')
        throw toError(err, 'ripple: read failed')
      } finally {
        if (onReleaseWaiter) releaseWaiters.delete(onReleaseWaiter)
        if (onDisconnectWaiter) disconnectWaiters.delete(onDisconnectWaiter)
        options?.signal?.removeEventListener('abort', cancel)
        activeReads.delete(cancel)
      }
    }

    const readRange = async (
      fileIndex: number,
      fileSize: number,
      offset: number,
      length: number,
      options?: ReadOptions,
    ): Promise<Uint8Array> => {
      requireActive()
      if (options?.signal?.aborted) throw rippleError('aborted', 'ripple: read aborted')
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        throw rippleError('invalid', 'offset must be a non-negative integer')
      }
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
        throw rippleError('invalid', 'length must be a non-negative integer')
      }
      if (offset > fileSize) {
        throw rippleError('invalid', 'read offset is past end of file')
      }
      const total = Math.min(length, fileSize - offset)
      if (total === 0) return new Uint8Array(0)
      if (total <= CLIENT_MAX_READ_BYTES) {
        return readChunk(fileIndex, offset, total, options)
      }
      const out = new Uint8Array(total)
      let at = 0
      while (at < total) {
        const chunkLen = Math.min(CLIENT_MAX_READ_BYTES, total - at)
        const chunk = await readChunk(fileIndex, offset + at, chunkLen, options)
        out.set(chunk, at)
        at += chunk.byteLength
        if (chunk.byteLength === 0) break
      }
      return at === total ? out : out.slice(0, at)
    }

    const toFileHandle = (info: RippleFileInfo): RippleFile => {
      const read = (offset: number, length: number, options?: ReadOptions) =>
        readRange(info.index, info.size, offset, length, options)

      const stream = (options?: StreamOptions): ReadableStream<Uint8Array> => {
        const start = options?.start ?? 0
        const end = options?.end ?? info.size
        const rawChunkSize = options?.chunkSize ?? CLIENT_DEFAULT_CHUNK_BYTES
        if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0) {
          throw rippleError('invalid', 'stream start must be a non-negative integer')
        }
        if (typeof end !== 'number' || !Number.isSafeInteger(end) || end < start || end > info.size) {
          throw rippleError('invalid', 'stream end must be between start and file size')
        }
        if (typeof rawChunkSize !== 'number' || !Number.isSafeInteger(rawChunkSize) || rawChunkSize <= 0) {
          throw rippleError('invalid', 'stream chunkSize must be a positive integer')
        }
        const chunkSize = Math.min(rawChunkSize, CLIENT_MAX_READ_BYTES)
        let cursor = start
        let closed = false
        const streamAbort = new AbortController()
        let cleanupAbort: (() => void) | undefined

        return new ReadableStream<Uint8Array>({
          start(controller) {
            const onExternalAbort = () => {
              if (closed) return
              closed = true
              streamAbort.abort()
              controller.error(rippleError('aborted', 'ripple: stream aborted'))
            }
            const onRelease = () => {
              if (closed) return
              closed = true
              streamAbort.abort()
              controller.error(rippleError('disposed', 'ripple: torrent handle has been released'))
            }
            const onDisconnect = () => {
              if (closed) return
              closed = true
              streamAbort.abort()
              controller.error(rippleError('unavailable', 'ripple: connection to Ripple closed'))
            }
            if (options?.signal) {
              if (options.signal.aborted) { onExternalAbort(); return }
              options.signal.addEventListener('abort', onExternalAbort, { once: true })
            }
            if (released) { onRelease(); return }
            if (isUnavailable()) { onDisconnect(); return }
            releaseWaiters.add(onRelease)
            disconnectWaiters.add(onDisconnect)
            cleanupAbort = () => {
              options?.signal?.removeEventListener('abort', onExternalAbort)
              releaseWaiters.delete(onRelease)
              disconnectWaiters.delete(onDisconnect)
            }
          },
          async pull(controller) {
            if (closed) return
            if (cursor >= end) {
              closed = true
              cleanupAbort?.()
              controller.close()
              return
            }
            const len = Math.min(chunkSize, end - cursor)
            try {
              const chunk = await readChunk(info.index, cursor, len, {
                signal: streamAbort.signal,
                prioritize: options?.prioritize,
                bulk: options?.bulk,
              })
              if (closed) return
              if (chunk.byteLength === 0) {
                closed = true
                cleanupAbort?.()
                controller.close()
                return
              }
              cursor += chunk.byteLength
              controller.enqueue(chunk)
              if (cursor >= end) {
                closed = true
                cleanupAbort?.()
                controller.close()
              }
            } catch (err) {
              const alreadyClosed = closed || streamAbort.signal.aborted || released || isUnavailable()
              closed = true
              cleanupAbort?.()
              if (alreadyClosed) return
              throw toError(err, 'ripple: stream failed')
            }
          },
          cancel() {
            closed = true
            streamAbort.abort()
            cleanupAbort?.()
          },
        })
      }

      const readWholeParts = async (options?: FileDataOptions): Promise<ArrayBuffer[]> => {
        requireActive()
        if (options?.signal?.aborted) throw rippleError('aborted', 'ripple: read aborted')
        const rawChunkSize = options?.chunkSize ?? CLIENT_MAX_READ_BYTES
        if (typeof rawChunkSize !== 'number' || !Number.isSafeInteger(rawChunkSize) || rawChunkSize <= 0) {
          throw rippleError('invalid', 'chunkSize must be a positive integer')
        }
        const chunkSize = Math.min(rawChunkSize, CLIENT_MAX_READ_BYTES)
        if (info.size === 0) return []
        const parts: ArrayBuffer[] = []
        let offset = 0
        while (offset < info.size) {
          const chunk = await readChunk(info.index, offset, Math.min(chunkSize, info.size - offset), {
            signal: options?.signal,
            prioritize: true,
            bulk: true,
          })
          if (chunk.byteLength === 0) break
          parts.push(toStrictArrayBuffer(chunk))
          offset += chunk.byteLength
        }
        return parts
      }

      const arrayBuffer = async (options?: FileDataOptions): Promise<ArrayBuffer> => {
        const parts = await readWholeParts(options)
        if (parts.length === 0) return new ArrayBuffer(0)
        if (parts.length === 1 && parts[0]) return parts[0]
        const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
        const combined = new Uint8Array(total)
        let at = 0
        for (const part of parts) {
          combined.set(new Uint8Array(part), at)
          at += part.byteLength
        }
        return combined.buffer
      }

      const blob = async (options?: FileDataOptions & { type?: string }): Promise<Blob> => {
        const parts = await readWholeParts(options)
        return new Blob(parts, options?.type ? { type: options.type } : undefined)
      }

      const file = async (options?: FileDataOptions & { type?: string, lastModified?: number }): Promise<File> => {
        const parts = await readWholeParts(options)
        const init: FilePropertyBag = {}
        if (options?.type !== undefined) init.type = options.type
        if (options?.lastModified !== undefined) init.lastModified = options.lastModified
        return new File(parts, info.name, init)
      }

      return { ...info, read, stream, arrayBuffer, blob, file }
    }

    const waitUntil = (
      evaluate: (current: RippleTorrentStatus) => { done: true } | { done: false } | { fail: Error },
      options?: WaitOptions,
    ): Promise<RippleTorrentStatus> => {
      requireActive()
      if (options?.signal?.aborted) return Promise.reject(rippleError('aborted', 'ripple: operation aborted'))

      if (remoteSubId !== null) {
        if (cachedStatus.storageUnavailable) {
          return Promise.reject(rippleError('storage-unavailable', cachedStatus.error || 'browser storage is unavailable'))
        }
        if (cachedStatus.error) return Promise.reject(rippleError('failed', cachedStatus.error))
        const immediate = evaluate(cachedStatus)
        if ('fail' in immediate) return Promise.reject(immediate.fail)
        if (immediate.done) return Promise.resolve(cachedStatus)
      }

      return new Promise<RippleTorrentStatus>((resolve, reject) => {
        let settled = false
        let offProgress = () => {}
        let onAbort = () => {}
        let onDisconnect = () => {}
        let onRelease = () => {}
        let onSubscribeError = (_err: RippleError) => {}

        const finishResolve = (val: RippleTorrentStatus) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(val)
        }

        const finishReject = (err: Error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        }

        const cleanup = () => {
          offProgress()
          options?.signal?.removeEventListener('abort', onAbort)
          disconnectWaiters.delete(onDisconnect)
          releaseWaiters.delete(onRelease)
          subscribeErrorWaiters.delete(onSubscribeError)
        }

        const check = (snap: RippleTorrentStatus) => {
          if (snap.storageUnavailable) {
            finishReject(rippleError('storage-unavailable', snap.error || 'browser storage is unavailable'))
            return
          }
          if (snap.error) {
            finishReject(rippleError('failed', snap.error))
            return
          }
          const verdict = evaluate(snap)
          if ('fail' in verdict) { finishReject(verdict.fail); return }
          if (verdict.done) finishResolve(snap)
        }

        onAbort = () => finishReject(rippleError('aborted', 'ripple: operation aborted'))
        onDisconnect = () => finishReject(rippleError('unavailable', 'ripple: connection to Ripple closed'))
        onRelease = () => finishReject(rippleError('disposed', 'ripple: torrent handle has been released'))
        onSubscribeError = (err: RippleError) => finishReject(err)

        options?.signal?.addEventListener('abort', onAbort, { once: true })
        disconnectWaiters.add(onDisconnect)
        releaseWaiters.add(onRelease)
        subscribeErrorWaiters.add(onSubscribeError)
        offProgress = onProgress(check)

        if (!settled) {
          void status().then((fresh) => {
            if (!settled) check(fresh)
          }, (err) => {
            finishReject(toError(err, 'ripple: status check failed'))
          })
        }
      })
    }

    const waitForMetadata = (options?: WaitOptions): Promise<RippleTorrentStatus> =>
      waitUntil((snap) => (snap.metadataReady ? { done: true } : { done: false }), options)

    const files = async (options?: WaitOptions): Promise<RippleFile[]> => {
      const readyStatus = await waitForMetadata(options)
      return readyStatus.files.map(toFileHandle)
    }

    const file = async (indexOrPath: number | string, options?: WaitOptions): Promise<RippleFile> => {
      if (typeof indexOrPath !== 'number' && typeof indexOrPath !== 'string') {
        throw rippleError('invalid', 'file lookup expects an index or path string')
      }
      const list = await files(options)
      if (typeof indexOrPath === 'number') {
        const match = list.find((item) => item.index === indexOrPath)
        if (!match) throw rippleError('not-found', `file index ${indexOrPath} not found`)
        return match
      }
      const byPath = list.find((item) => item.path === indexOrPath)
      if (byPath) return byPath
      const byName = list.filter((item) => item.name === indexOrPath)
      if (byName.length === 1 && byName[0]) return byName[0]
      if (byName.length > 1) {
        throw rippleError('invalid', `ambiguous file name '${indexOrPath}'; pass a full path or index`)
      }
      throw rippleError('not-found', `file '${indexOrPath}' not found`)
    }

    const selectFiles = async (indices: number[] | null): Promise<RippleTorrentStatus> => {
      const cleaned = indices === null ? null : dedupeFileIndices(indices)
      const next = await runRpc(() => via.selectFiles(initial.handleId, cleaned))
      cachedStatus = next
      return next
    }

    const waitForComplete = (options?: { files?: number[], signal?: AbortSignal }): Promise<RippleTorrentStatus> => {
      const requested = options?.files !== undefined ? dedupeFileIndices(options.files) : null
      if (requested !== null && requested.length === 0) {
        return Promise.reject(rippleError('invalid', 'no target files to wait for'))
      }
      return waitUntil((snap) => {
        if (snap.storageFull) {
          return { fail: rippleError('storage-full', 'browser storage is full') }
        }
        if (snap.tooBig) {
          return { fail: rippleError('storage-full', 'a chosen file is bigger than the room this browser gives') }
        }
        if (!snap.metadataReady) return { done: false }
        let targets: RippleFileInfo[]
        if (requested !== null) {
          const byIdx = new Map(snap.files.map((item) => [item.index, item]))
          targets = []
          for (const idx of requested) {
            const match = byIdx.get(idx)
            if (!match) return { fail: rippleError('invalid', `unknown file index ${idx}`) }
            targets.push(match)
          }
        } else {
          targets = snap.files.filter((item) => item.selected)
          if (targets.length === 0) {
            return { fail: rippleError('invalid', 'no files selected to wait for') }
          }
        }
        return targets.every((item) => item.progress >= 1) ? { done: true } : { done: false }
      }, { signal: options?.signal })
    }

    const release = async (): Promise<void> => {
      if (released) return
      released = true
      entries.delete(managed)
      for (const cancel of [...activeReads]) cancel()
      activeReads.clear()
      for (const wake of [...releaseWaiters]) wake()
      releaseWaiters.clear()
      disconnectWaiters.clear()
      subscribeErrorWaiters.clear()
      listeners.clear()
      if (remoteSubId !== null) {
        const id = remoteSubId
        remoteSubId = null
        if (!isUnavailable()) void via.unsubscribe(id).catch(() => {})
      }
      if (!isUnavailable()) await via.release(initial.handleId).catch(() => {})
    }

    const managed: ManagedEntry = {
      onDisconnect: () => {
        if (disconnected) return
        disconnected = true
        for (const cancel of [...activeReads]) cancel()
        for (const wake of [...disconnectWaiters]) wake()
        disconnectWaiters.clear()
        subscribeErrorWaiters.clear()
      },
      release,
    }
    entries.add(managed)

    return {
      get infoHash() { return initial.infoHash },
      get released() { return released },
      status,
      waitForMetadata,
      files,
      file,
      selectFiles,
      onProgress,
      waitForComplete,
      release,
      [ASYNC_DISPOSE]: release,
    } as RippleTorrent
  }

  const available = async (): Promise<'ready' | 'unavailable' | 'outdated'> => {
    if (disposed) return 'unavailable'
    try {
      await ensure()
      return 'ready'
    } catch (err) {
      return isRippleError(err) && err.code === 'outdated' ? 'outdated' : 'unavailable'
    }
  }

  const add = async (source: TorrentSource, options?: AddTorrentOptions): Promise<RippleTorrent> => {
    if (disposed) throw rippleError('disposed', 'ripple: client has been disposed')
    if (options?.signal?.aborted) throw rippleError('aborted', 'ripple: add aborted')
    const cleanedFiles = options?.files !== undefined ? dedupeFileIndices(options.files) : undefined
    const via = await ensure()
    if (options?.signal?.aborted) throw rippleError('aborted', 'ripple: add aborted')

    let cancelled = false
    const addRpc = via.add(source, {
      ...(cleanedFiles !== undefined ? { files: cleanedFiles } : {}),
      ...(options?.sequential !== undefined ? { sequential: options.sequential } : {}),
    })
    void addRpc.then((res) => {
      if (cancelled && res.ok && hub === via) {
        void via.release(res.value.handleId).catch(() => {})
      }
    }, () => {})

    let onAbortWaiter: (() => void) | undefined
    let onDisconnectWaiter: (() => void) | undefined
    let onDisposeWaiter: (() => void) | undefined
    let added: WireAddResult
    try {
      const interrupt = new Promise<never>((_, reject) => {
        onAbortWaiter = () => {
          cancelled = true
          reject(rippleError('aborted', 'ripple: add aborted'))
        }
        onDisconnectWaiter = () => {
          cancelled = true
          reject(rippleError('unavailable', 'ripple: connection to Ripple closed'))
        }
        onDisposeWaiter = () => {
          cancelled = true
          reject(rippleError('disposed', 'ripple: client has been disposed'))
        }
        options?.signal?.addEventListener('abort', onAbortWaiter, { once: true })
        clientDisconnectWaiters.add(onDisconnectWaiter)
        clientDisposeWaiters.add(onDisposeWaiter)
      })
      added = unwrap(await Promise.race([addRpc, interrupt]))
    } catch (err) {
      cancelled = true
      throw toError(err, 'ripple: could not add torrent')
    } finally {
      if (onAbortWaiter) options?.signal?.removeEventListener('abort', onAbortWaiter)
      if (onDisconnectWaiter) clientDisconnectWaiters.delete(onDisconnectWaiter)
      if (onDisposeWaiter) clientDisposeWaiters.delete(onDisposeWaiter)
    }

    if (options?.signal?.aborted || disposed) {
      cancelled = true
      if (hub === via) void via.release(added.handleId).catch(() => {})
      throw disposed
        ? rippleError('disposed', 'ripple: client has been disposed')
        : rippleError('aborted', 'ripple: add aborted')
    }

    return makeTorrent(via, added)
  }

  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    for (const wake of [...clientDisposeWaiters]) wake()
    clientDisposeWaiters.clear()
    const pending = [...entries].map((entry) => entry.release())
    entries.clear()
    await Promise.allSettled(pending)
    connAbort?.abort()
    connAbort = null
    hub = null
  }

  return {
    available,
    add,
    dispose,
    [ASYNC_DISPOSE]: dispose,
  } as RippleClient
}
