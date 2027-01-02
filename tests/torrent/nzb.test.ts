import { describe, expect, it } from 'vitest'

import { createNzbReader, NntpPool, validateNntpConfig } from '../../src/torrent/nntp'
import { decodeYenc, matchNzbFiles, parseNzb } from '../../src/torrent/nzb'

const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let bit = 0; bit < 8; bit++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[i] = c >>> 0
}
const crc32Hex = (bytes: Uint8Array): string => {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

const encodeYencPart = (payload: Uint8Array, name: string, begin: number, total: number, part: number, crcOverride?: string): Uint8Array => {
  const out: number[] = []
  const pushText = (s: string) => { for (const ch of s) out.push(ch.charCodeAt(0)) }
  const end = begin + payload.length - 1
  pushText(`=ybegin part=${part} line=128 size=${total} name=${name}\r\n`)
  pushText(`=ypart begin=${begin} end=${end}\r\n`)
  let lineLen = 0
  for (let i = 0; i < payload.length; i++) {
    const encoded = (payload[i]! + 42) & 0xff
    const needsEscape = encoded === 0x00 || encoded === 0x0a || encoded === 0x0d || encoded === 0x3d
    if (lineLen === 0 && !needsEscape && encoded === 0x2e) out.push(0x2e)
    if (needsEscape) {
      if (lineLen === 0 && encoded === 0x3d) out.push(0x3d, (encoded + 64) & 0xff)
      else out.push(0x3d, (encoded + 64) & 0xff)
      lineLen += 2
    } else {
      out.push(encoded)
      lineLen += 1
    }
    if (lineLen >= 128) {
      pushText('\r\n')
      lineLen = 0
    }
  }
  if (lineLen > 0) pushText('\r\n')
  pushText(`=yend size=${payload.length} part=${part} pcrc32=${crcOverride ?? crc32Hex(payload)}\r\n`)
  return Uint8Array.from(out)
}

const mockNet = (articles: Record<string, Uint8Array>, opts: { requireAuth?: boolean, authOk?: boolean } = {}) => {
  const commands: string[] = []
  const destroyed: number[] = []
  let seq = 0
  const net = {
    connect: () => {
      const id = ++seq
      const handlers = new Map<string, ((arg?: any) => void)[]>()
      const emit = (event: string, arg?: any) => {
        for (const fn of handlers.get(event) ?? []) fn(arg)
      }
      const enc = new TextEncoder()
      const dec = new TextDecoder()
      let authed = !opts.requireAuth
      const reply = (bytes: Uint8Array | string) => {
        queueMicrotask(() => emit('data', typeof bytes === 'string' ? enc.encode(bytes) : bytes))
      }
      reply('200 Mock NNTP ready\r\n')
      return {
        on: (event: string, listener: (arg?: any) => void) => {
          const list = handlers.get(event) ?? []
          list.push(listener)
          handlers.set(event, list)
        },
        write: (raw: string | Uint8Array) => {
          const line = (typeof raw === 'string' ? raw : dec.decode(raw)).trim()
          commands.push(line)
          if (line.startsWith('AUTHINFO USER ')) {
            reply('381 Password required\r\n')
          } else if (line.startsWith('AUTHINFO PASS ')) {
            if (opts.authOk !== false) {
              authed = true
              reply('281 Authentication accepted\r\n')
            } else {
              reply('481 Authentication rejected\r\n')
            }
          } else if (line.startsWith('BODY ')) {
            if (!authed) { reply('480 Authentication required\r\n'); return }
            const idMatch = /^BODY <([^>]+)>$/.exec(line)
            const body = idMatch ? articles[idMatch[1]!] : undefined
            if (!body) {
              reply('430 No such article\r\n')
              return
            }
            const head = enc.encode(`222 0 <${idMatch![1]}> body\r\n`)
            const merged = new Uint8Array(head.length + body.length + 3)
            merged.set(head, 0)
            merged.set(body, head.length)
            merged.set(enc.encode('.\r\n'), head.length + body.length)
            reply(merged)
          } else if (line === 'QUIT') {
            reply('205 Bye\r\n')
          }
        },
        destroy: () => {
          destroyed.push(id)
          queueMicrotask(() => emit('close'))
        },
      }
    },
  }
  return { net, commands, destroyed }
}

describe('parseNzb', () => {
  it('parses XML entities, extracts quoted filenames, and sorts segments by number', () => {
    const xml = `<?xml version="1.0"?>
    <nzb>
      <file subject='Sample - &quot;Show.S01E01 &amp; Extra.mkv&quot; yEnc (1/2)'>
        <segments>
          <segment bytes="10" number="2">seg2&amp;id@example.test</segment>
          <segment bytes="10" number="1">seg1@example.test</segment>
        </segments>
      </file>
    </nzb>`
    const files = parseNzb(xml)
    expect(files).toHaveLength(1)
    expect(files[0]!.name).toBe('Show.S01E01 & Extra.mkv')
    expect(files[0]!.totalBytes).toBe(20)
    expect(files[0]!.segments.map((s) => s.messageId)).toEqual(['seg1@example.test', 'seg2&id@example.test'])
  })
})

describe('decodeYenc', () => {
  it('decodes escapes, dot-unstuffing, =ypart bounds, and validates CRC-32', () => {
    const payload = Uint8Array.from({ length: 160 }, (_, i) => i)
    const encoded = encodeYencPart(payload, 'test.bin', 1, 320, 1)
    const decoded = decodeYenc(encoded)
    expect(decoded.crcOk).toBe(true)
    expect(decoded.begin).toBe(1)
    expect(decoded.end).toBe(160)
    expect(decoded.name).toBe('test.bin')
    expect(Array.from(decoded.data)).toEqual(Array.from(payload))

    const bad = decodeYenc(encodeYencPart(payload, 'test.bin', 1, 320, 1, '00000000'))
    expect(bad.crcOk).toBe(false)

    const truncated = encodeYencPart(payload, 'test.bin', 1, 320, 1)
    const cut = truncated.findIndex((_, i) => i > 10 && String.fromCharCode(...truncated.subarray(i, i + 6)) === '=yend ')
    expect(decodeYenc(truncated.subarray(0, cut)).crcOk).toBe(false)
  })
})

describe('matchNzbFiles', () => {
  it('matches by basename ignoring pads and handles single-file pairs directly', () => {
    const files = [
      { subject: '"ep1.mkv"', name: 'ep1.mkv', segments: [{ number: 1, bytes: 100, messageId: 'a' }], totalBytes: 100 },
    ]
    const layout = {
      storageIndex: 0,
      pieceLength: 16384,
      numPieces: 1,
      totalSize: 100,
      contentSize: 100,
      files: [{ path: 'dir/different-name.mkv', size: 100, offset: 0, pad: false }],
    }
    expect([...matchNzbFiles(files, layout).keys()]).toEqual([0])

    const multi = {
      storageIndex: 0,
      pieceLength: 16384,
      numPieces: 2,
      totalSize: 220,
      contentSize: 200,
      files: [
        { path: 'pad', size: 20, offset: 0, pad: true },
        { path: 'season/EP1.MKV', size: 100, offset: 20, pad: false },
        { path: 'season/other.mkv', size: 100, offset: 120, pad: false },
      ],
    }
    expect([...matchNzbFiles(files, multi).keys()]).toEqual([1])
  })
})

describe('NntpPool and createNzbReader', () => {
  it('rejects TLS configs without downgrading to plaintext', () => {
    expect(validateNntpConfig({ host: 'news.example.test', port: 563 })).toMatch(/TLS/i)
    expect(validateNntpConfig({ host: 'news.example.test', port: '563' as unknown as number })).toMatch(/TLS/i)
    expect(validateNntpConfig({ host: 'news.example.test', port: 119, tls: true })).toMatch(/TLS/i)
    expect(validateNntpConfig({ host: 'news.example.test', port: 119 })).toBeNull()
  })

  it('handles variable segment sizes, missing segment 0, in-flight dedup, and rejects injected message IDs', async () => {
    const p1 = Uint8Array.from({ length: 30 }, (_, i) => i)
    const p2 = Uint8Array.from({ length: 50 }, (_, i) => 50 + i)
    const p3 = Uint8Array.from({ length: 20 }, (_, i) => 120 + i)
    const full = new Uint8Array(100)
    full.set(p1, 0)
    full.set(p2, 30)
    full.set(p3, 80)

    const mock = mockNet({
      'seg2@test': encodeYencPart(p2, 'var.bin', 31, 100, 2),
      'seg3@test': encodeYencPart(p3, 'var.bin', 81, 100, 3),
    })
    const pool = new NntpPool(mock.net, { host: 'news.example.test', port: 119, connections: 4 })
    const reader = createNzbReader({
      subject: '"var.bin"',
      name: 'var.bin',
      totalBytes: 100,
      segments: [
        { number: 1, bytes: 30, messageId: 'missing-seg1@test' },
        { number: 2, bytes: 50, messageId: 'seg2@test' },
        { number: 3, bytes: 20, messageId: 'seg3@test' },
      ],
    }, pool)

    const [a, b, c] = await Promise.all([
      reader(40, 20, new AbortController().signal),
      reader(45, 25, new AbortController().signal),
      reader(70, 20, new AbortController().signal),
    ])
    expect(Array.from(a ?? [])).toEqual(Array.from(full.subarray(40, 60)))
    expect(Array.from(b ?? [])).toEqual(Array.from(full.subarray(45, 70)))
    expect(Array.from(c ?? [])).toEqual(Array.from(full.subarray(70, 90)))
    // Concurrent reads overlapping seg2 should only send one BODY <seg2@test>.
    expect(mock.commands.filter((cmd) => cmd === 'BODY <seg2@test>')).toHaveLength(1)
    expect(await pool.fetchBody('foo@bar> EXTRA')).toBeUndefined()
    expect(mock.commands.some((cmd) => cmd.includes('EXTRA'))).toBe(false)
    pool.close()
  })

  it('authenticates, reads across segments, rejects corrupt CRC, and closes sockets cleanly', async () => {
    const p1 = Uint8Array.from({ length: 64 }, (_, i) => i)
    const p2 = Uint8Array.from({ length: 40 }, (_, i) => 100 + i)
    const full = new Uint8Array(104)
    full.set(p1, 0)
    full.set(p2, 64)

    const mock = mockNet({
      'seg1@test': encodeYencPart(p1, 'clip.bin', 1, 104, 1),
      'seg2@test': encodeYencPart(p2, 'clip.bin', 65, 104, 2),
    }, { requireAuth: true })
    const pool = new NntpPool(mock.net, { host: 'news.example.test', port: 119, username: 'u', password: 'p', connections: 1 })
    const reader = createNzbReader({
      subject: '"clip.bin"',
      name: 'clip.bin',
      totalBytes: 104,
      segments: [
        { number: 1, bytes: 64, messageId: 'seg1@test' },
        { number: 2, bytes: 40, messageId: 'seg2@test' },
      ],
    }, pool)

    const slice = await reader(50, 30, new AbortController().signal)
    expect(Array.from(slice ?? [])).toEqual(Array.from(full.subarray(50, 80)))
    expect(mock.commands).toContain('AUTHINFO USER u')
    expect(mock.commands).toContain('AUTHINFO PASS p')

    pool.close()
    expect(mock.commands).toContain('QUIT')
    expect(mock.destroyed).toHaveLength(1)

    const badMock = mockNet({
      'bad@test': encodeYencPart(p1, 'clip.bin', 1, 64, 1, 'deadbeef'),
    })
    const badPool = new NntpPool(badMock.net, { host: 'news.example.test', port: 119 })
    const badReader = createNzbReader({
      subject: '"clip.bin"',
      name: 'clip.bin',
      totalBytes: 64,
      segments: [{ number: 1, bytes: 64, messageId: 'bad@test' }],
    }, badPool)
    expect(await badReader(0, 64, new AbortController().signal)).toBeUndefined()
    badPool.close()
  })
})
