// The BEP 52 merkle tree of one file, checked against libtorrent 2.0.13 with the vectors in merkle.test.ts. Leaves and
// pieces are filled with different values, and a mix-up gives a plausible root that matches nothing.

/** Fixed by BEP 52, whatever the piece length. */
export const V2_BLOCK_BYTES = 16 * 1024

export const V2_HASH_BYTES = 32

/** The fill for a missing leaf. */
const ZERO_HASH = new Uint8Array(V2_HASH_BYTES)

export const sha256 = async (bytes: Uint8Array): Promise<Uint8Array> =>
  // copied: this page is cross-origin isolated, and a view over a SharedArrayBuffer is no BufferSource
  new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer))

const pair = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const out = new Uint8Array(V2_HASH_BYTES * 2)
  out.set(left, 0)
  out.set(right, V2_HASH_BYTES)
  return out
}

export const blocksPerPiece = (pieceLength: number): number => Math.max(1, Math.floor(pieceLength / V2_BLOCK_BYTES))

const nextPowerOfTwo = (value: number): number => {
  let size = 1
  while (size < value) size *= 2
  return size
}

/**
 * Two rules: a file of one piece or less is padded to the next power of two of its own leaf count, a larger one to whole
 * pieces, which gives the layer that `piece layers` publishes.
 */
export const paddedLeafCount = (size: number, pieceLength: number): number => {
  const leaves = Math.ceil(size / V2_BLOCK_BYTES)
  if (leaves <= 0) return 0
  if (size <= pieceLength) return nextPowerOfTwo(leaves)
  return Math.ceil(size / pieceLength) * blocksPerPiece(pieceLength)
}

/**
 * The fill for a missing piece: what a piece of `2 ** levels` zero leaves hashes to. At 16 KiB pieces it equals the leaf
 * fill, so a fixture of that size cannot tell the two apart.
 */
export const padHashFor = async (levels: number): Promise<Uint8Array> => {
  let hash: Uint8Array = ZERO_HASH
  for (let i = 0; i < levels; i++) hash = await sha256(pair(hash, hash))
  return hash
}

const layerUp = async (nodes: Uint8Array[]): Promise<Uint8Array[]> => {
  const out: Uint8Array[] = []
  for (let i = 0; i < nodes.length; i += 2) out.push(await sha256(pair(nodes[i]!, nodes[i + 1]!)))
  return out
}

export type FileHashes = {
  /** Null for a zero-length file. */
  root: Uint8Array | null
  /**
   * One hash per piece, for `piece layers`. Empty for a file of one piece or less: libtorrent refuses an entry that
   * matches no root, while a missing one for a larger file loads and never verifies.
   */
  layer: Uint8Array[]
}

/** `leaves` are the hashes of the file's 16 KiB blocks in order, the last one hashed short and never zero-filled. */
export const merkleTree = async (
  leaves: Uint8Array[], size: number, pieceLength: number,
): Promise<FileHashes> => {
  if (size <= 0 || !leaves.length) return { root: null, layer: [] }

  const wanted = paddedLeafCount(size, pieceLength)
  if (leaves.length > wanted) {
    throw new Error(`merkle: ${leaves.length} leaves for a file of ${size} bytes that wants at most ${wanted}`)
  }
  let nodes = [...leaves]
  while (nodes.length < wanted) nodes.push(ZERO_HASH)

  // up to the layer where one node covers one piece
  const perPiece = blocksPerPiece(pieceLength)
  let levels = 0
  while (nodes.length > 1 && (1 << levels) < perPiece) {
    nodes = await layerUp(nodes)
    levels += 1
  }
  const layer = size > pieceLength ? [...nodes] : []

  // and on to the root, where an odd level is filled with a missing piece, not a missing leaf
  let filler = await padHashFor(levels)
  while (nodes.length > 1) {
    if (nodes.length % 2) nodes = [...nodes, filler]
    nodes = await layerUp(nodes)
    filler = await sha256(pair(filler, filler))
  }
  return { root: nodes[0]!, layer }
}

export const merkleTreeOf = async (
  content: Uint8Array, pieceLength: number,
): Promise<FileHashes> => {
  const leaves: Uint8Array[] = []
  for (let at = 0; at < content.length; at += V2_BLOCK_BYTES) {
    leaves.push(await sha256(content.subarray(at, Math.min(at + V2_BLOCK_BYTES, content.length))))
  }
  return merkleTree(leaves, content.length, pieceLength)
}
