const TABLE = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
  return c
})

/** The state after `chunk`: it starts at 0xFFFFFFFF, and the checksum is the last state with every bit flipped. */
export const crc32 = (state: number, chunk: Uint8Array): number => {
  let c = state
  for (let i = 0; i < chunk.length; i++) c = TABLE[(c ^ chunk[i]!) & 0xFF]! ^ (c >>> 8)
  return c
}
