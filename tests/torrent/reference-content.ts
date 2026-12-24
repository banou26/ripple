import { createHash } from 'node:crypto'

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest()

/**
 * The bytes the reference torrents describe, regenerated rather than shipped: a sha256 chain from each file's own seed, as
 * in the generator that built the fixtures. INCOMPRESSIBLE on purpose, since content that repeated would let two different
 * padding rules agree by accident.
 */
export const referenceBytes = (seed: string, size: number): Uint8Array => {
  const out = new Uint8Array(size)
  let hash = sha256(seed)
  for (let at = 0; at < size; at += 32) {
    hash = sha256(hash)
    out.set(hash.subarray(0, Math.min(32, size - at)), at)
  }
  return out
}
