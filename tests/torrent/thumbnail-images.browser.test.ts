import { del } from 'idb-keyval'
import { expect, it, vi } from 'vitest'

import { clearGroupAppearance, GROUP_APPEARANCE_KEY, groupImageKey, saveGroupImage } from '../../src/torrent/group-appearance'
import { shrinkThumbnail, thumbnailFor } from '../../src/torrent/thumbnail-store'
import { thumbnailType } from '../../src/torrent/thumbnail'

// Enough detail that a second compression of the 320 px cover loses information.
const picture = async (width: number, height: number, transparent = false) => {
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('missing canvas')
  const pixels = ctx.createImageData(width, height)
  let seed = 41
  for (let i = 0; i < pixels.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    pixels.data[i] = seed >>> 24
    pixels.data[i + 1] = seed >>> 16 & 255
    pixels.data[i + 2] = seed >>> 8 & 255
    pixels.data[i + 3] = 255
  }
  ctx.putImageData(pixels, 0, 0)
  if (transparent) ctx.clearRect(0, 0, 40, 40)
  return canvas.convertToBlob({ type: 'image/png' })
}

it.each(['opaque', 'transparent'])('keeps the top corner %s when shrinking the preview', async (kind) => {
  const transparent = kind === 'transparent'
  const source = await picture(640, 360, transparent)
  const saved = await shrinkThumbnail(source)
  const type = thumbnailType(new Uint8Array(await saved.arrayBuffer()))
  expect(saved.type).toBe(type)
  expect(saved.size).toBeLessThan(source.size)
  if (!transparent) {
    expect(['image/jpeg', 'image/webp']).toContain(type)
    expect(saved.size).toBeLessThan(source.size / 8)
  }
  const image = await createImageBitmap(saved)
  try {
    expect([image.width, image.height]).toEqual([320, 180])
    const ctx = new OffscreenCanvas(1, 1).getContext('2d')
    if (!ctx) throw new Error('missing canvas')
    ctx.drawImage(image, 0, 0)
    expect(ctx.getImageData(0, 0, 1, 1).data[3]).toBe(transparent ? 0 : 255)
  } finally {
    image.close()
  }
})

it('compresses a group cover once and names it by the bytes it displays', async () => {
  const source = await picture(320, 720)
  const convert = vi.spyOn(OffscreenCanvas.prototype, 'convertToBlob')
  const id = 'thumbnail-album'
  try {
    const { hash } = await saveGroupImage(id, source)
    const url = thumbnailFor(groupImageKey(id, hash))
    if (!url) throw new Error('no group picture')
    const saved = await (await fetch(url)).blob()
    const digest = await crypto.subtle.digest('SHA-256', await saved.arrayBuffer())
    const name = [...new Uint8Array(digest, 0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('')
    const attempts = convert.mock.calls.filter(([options]) => options?.type === 'image/webp')
    expect(saved.size).toBeGreaterThan(64 * 1024)
    expect(attempts).toHaveLength(1)
    expect(hash).toBe(name)
  } finally {
    convert.mockRestore()
    await clearGroupAppearance(id)
    await del(GROUP_APPEARANCE_KEY)
  }
})
