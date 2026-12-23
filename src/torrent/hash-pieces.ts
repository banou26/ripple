import type { FileHashes } from './merkle'
import type { SourceFile, TorrentPlan } from './make-torrent'

import { PIECE_HASH_BYTES, contentFiles, hasV1, hasV2 } from './make-torrent'
import { V2_BLOCK_BYTES, merkleTree, sha256 } from './merkle'

/** Reads exactly `length` bytes at `offset` from one file, or throws. */
export type ReadFile = (file: SourceFile, offset: number, length: number) => Promise<Uint8Array>

export type HashProgress = {
  hashedBytes: number
  totalBytes: number
  pieces: number
  pieceCount: number
  path: string
}

export type HashOptions = {
  signal?: AbortSignal
  onProgress?: (progress: HashProgress) => void
  /** Bounds memory to this plus one piece. Not small: a picker-granted read costs about 390 us per call at 16 KiB. */
  maxReadBytes?: number
}

const DEFAULT_MAX_READ = 4 * 1024 * 1024

export class HashCancelled extends Error {
  constructor() {
    super('hashing cancelled')
    this.name = 'HashCancelled'
  }
}

const sha1 = async (bytes: Uint8Array): Promise<Uint8Array> =>
  // copied: this page is cross-origin isolated, and a view over a SharedArrayBuffer is no BufferSource
  new Uint8Array(await crypto.subtle.digest('SHA-1', new Uint8Array(bytes).buffer))

export type HashedContent = {
  /** The v1 `pieces`, over the padded stream. Empty for a v2-only torrent. */
  pieces: Uint8Array
  /** One merkle tree per content file, in plan order. Empty for a v1 torrent. */
  fileHashes: FileHashes[]
}

/**
 * One pass for both formats, since a second read could find other bytes than the first. A v1 piece is a window over all
 * files in plan order, so it crosses file boundaries. Pads are zeros, never read, and have no merkle tree.
 */
export const hashPieces = async (
  plan: TorrentPlan,
  read: ReadFile,
  { signal, onProgress, maxReadBytes = DEFAULT_MAX_READ }: HashOptions = {},
): Promise<HashedContent> => {
  const wantV1 = hasV1(plan.format)
  const wantV2 = hasV2(plan.format)
  const out = new Uint8Array(wantV1 ? plan.pieceCount * PIECE_HASH_BYTES : 0)
  const fileHashes: FileHashes[] = []

  // only empty files: no pieces, and no error
  if (!plan.pieceCount) {
    // still one entry per file, which the encoder counts
    if (wantV2) for (let i = 0; i < contentFiles(plan).length; i++) fileHashes.push({ root: null, layer: [] })
    return { pieces: out, fileHashes }
  }

  const piece = new Uint8Array(wantV1 ? plan.pieceLength : 0)
  let filled = 0
  let done = 0
  let hashedBytes = 0
  let path = plan.files[0]!.path.join('/')

  const stop = () => { if (signal?.aborted) throw new HashCancelled() }
  const report = () => onProgress?.({ hashedBytes, totalBytes: plan.totalBytes, pieces: done, pieceCount: plan.pieceCount, path })

  const finish = async (length: number) => {
    if (wantV1) {
      const digest = await sha1(piece.subarray(0, length))
      out.set(digest, done * PIECE_HASH_BYTES)
    }
    done += 1
    filled = 0
    report()
  }

  // a v2 leaf is 16 KiB of one file, so this resets at every file, and a file's last leaf is hashed short, not filled
  const block = new Uint8Array(wantV2 ? V2_BLOCK_BYTES : 0)
  let blockFilled = 0
  let leaves: Uint8Array[] = []

  const takeBlocks = async (chunk: Uint8Array) => {
    let at = 0
    while (at < chunk.length) {
      const take = Math.min(V2_BLOCK_BYTES - blockFilled, chunk.length - at)
      block.set(chunk.subarray(at, at + take), blockFilled)
      blockFilled += take
      at += take
      if (blockFilled === V2_BLOCK_BYTES) { leaves.push(await sha256(block)); blockFilled = 0 }
    }
  }

  stop()
  for (const file of plan.files) {
    path = file.path.join('/')

    if (file.pad) {
      // written, not skipped: the buffer still holds the last piece
      let left = file.size
      while (left > 0) {
        stop()
        const take = Math.min(plan.pieceLength - filled, left)
        if (wantV1) piece.fill(0, filled, filled + take)
        filled += take
        left -= take
        if (filled === plan.pieceLength) await finish(plan.pieceLength)
      }
      continue
    }

    leaves = []
    blockFilled = 0
    let at = 0
    while (at < file.size) {
      stop()
      const want = Math.min(wantV1 ? plan.pieceLength - filled : maxReadBytes, file.size - at, maxReadBytes)
      const chunk = await read(file, at, want)
      // the file changed since the plan was made; filled with zeros, every piece would fail at a peer
      if (chunk.length !== want) {
        throw new Error(`${path} gave ${chunk.length} bytes of the ${want} at ${at}: the file changed while it was being read`)
      }
      if (wantV1) piece.set(chunk, filled)
      if (wantV2) await takeBlocks(chunk)
      filled += want
      at += want
      hashedBytes += want
      if (wantV1 && filled === plan.pieceLength) await finish(plan.pieceLength)
      else if (!wantV1) report()
    }

    if (wantV2) {
      if (blockFilled > 0) leaves.push(await sha256(block.subarray(0, blockFilled)))
      fileHashes.push(await merkleTree(leaves, file.size, plan.pieceLength))
    }
  }

  if (wantV1 && filled > 0) await finish(filled)

  if (wantV1 && done !== plan.pieceCount) {
    throw new Error(`hashed ${done} pieces where the plan wanted ${plan.pieceCount}: the files no longer add up to ${plan.paddedBytes} bytes`)
  }
  if (wantV2 && fileHashes.length !== contentFiles(plan).length) {
    throw new Error(`built ${fileHashes.length} merkle trees for ${contentFiles(plan).length} files`)
  }
  return { pieces: out, fileHashes }
}

/** Seconds left. Undefined for the first second, when the rate says nothing yet. */
export const hashEta = (progress: HashProgress, elapsedMs: number): number | undefined => {
  if (elapsedMs < 1_000 || progress.hashedBytes <= 0) return undefined
  const rate = progress.hashedBytes / (elapsedMs / 1_000)
  if (rate <= 0) return undefined
  return Math.round((progress.totalBytes - progress.hashedBytes) / rate)
}
