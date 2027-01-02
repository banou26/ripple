import type { TorrentFiles } from 'libtorrent-wasm'

export type NzbSegment = {
  number: number
  bytes: number
  messageId: string
}

export type NzbFile = {
  subject: string
  name: string
  segments: NzbSegment[]
  totalBytes: number
}

export type YencDecoded = {
  data: Uint8Array
  begin?: number
  end?: number
  size?: number
  name?: string
  crcOk: boolean
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

const decodeXml = (value: string): string =>
  value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const n = parseInt(code.slice(2), 16)
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match
    }
    if (code.startsWith('#')) {
      const n = parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match
    }
    return XML_ENTITIES[code.toLowerCase()] ?? match
  })

const attr = (tag: string, name: string): string => {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const match = re.exec(tag)
  return match ? decodeXml(match[1] ?? match[2] ?? '') : ''
}

const baseName = (value: string): string => {
  const normalized = value.replace(/\\/g, '/')
  const cut = normalized.lastIndexOf('/')
  return (cut >= 0 ? normalized.slice(cut + 1) : normalized).trim()
}

const subjectFileName = (subject: string): string => {
  const quoted = [...subject.matchAll(/"([^"]+)"/g)].map((m) => baseName(m[1]!)).filter(Boolean)
  const withExt = quoted.find((name) => /\.[a-z0-9]{1,8}$/i.test(name))
  if (withExt) return withExt
  if (quoted.length) return quoted[quoted.length - 1]!
  return baseName(subject.replace(/\s*\(\d+\/\d+\)\s*$/, '').replace(/\s+yEnc\b.*$/i, ''))
}

const positiveInt = (value: string | undefined): number | undefined => {
  if (!value || !/^\d+$/.test(value)) return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

/** Parse an NZB XML document without DOMParser so it works inside Web Workers. */
export const parseNzb = (xml: string): NzbFile[] => {
  const files: NzbFile[] = []
  const fileRe = /<file\b([^>]*)>([\s\S]*?)<\/file>/gi
  let fileMatch: RegExpExecArray | null
  while ((fileMatch = fileRe.exec(xml))) {
    const subject = attr(fileMatch[1]!, 'subject')
    const body = fileMatch[2]!
    const segments: NzbSegment[] = []
    const seen = new Set<number>()
    const segRe = /<segment\b([^>]*)>([\s\S]*?)<\/segment>/gi
    let segMatch: RegExpExecArray | null
    while ((segMatch = segRe.exec(body))) {
      const attrs = segMatch[1]!
      const number = Number(attr(attrs, 'number'))
      const bytes = Number(attr(attrs, 'bytes'))
      const messageId = decodeXml(segMatch[2]!).trim()
      if (!Number.isInteger(number) || number < 1 || seen.has(number) || !messageId) continue
      seen.add(number)
      segments.push({ number, bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0, messageId })
    }
    if (!segments.length) continue
    segments.sort((a, b) => a.number - b.number)
    const name = subjectFileName(subject) || `file-${files.length + 1}`
    files.push({
      subject,
      name,
      segments,
      totalBytes: segments.reduce((sum, seg) => sum + seg.bytes, 0),
    })
  }
  return files
}

const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let bit = 0; bit < 8; bit++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[i] = c >>> 0
}

const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const HEADER_VALUE = /\b([a-z0-9]+)=([^\s]+)/gi
const parseParams = (line: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const nameIdx = line.indexOf(' name=')
  if (nameIdx >= 0) out.name = line.slice(nameIdx + 6).trim()
  const head = nameIdx >= 0 ? line.slice(0, nameIdx) : line
  let match: RegExpExecArray | null
  HEADER_VALUE.lastIndex = 0
  while ((match = HEADER_VALUE.exec(head))) out[match[1]!.toLowerCase()] = match[2]!
  return out
}

const asciiDecoder = new TextDecoder('latin1')

const findLineEnd = (bytes: Uint8Array, from: number): number => {
  for (let i = from; i < bytes.length; i++) if (bytes[i] === 0x0a) return i
  return -1
}

const readHeaderLine = (bytes: Uint8Array, from: number, end: number): string =>
  asciiDecoder.decode(bytes.subarray(from, end > from && bytes[end - 1] === 0x0d ? end - 1 : end))

/** Decode a dot-stuffed NNTP yEnc body and verify its =yend footer and CRC-32. */
export const decodeYenc = (raw: Uint8Array): YencDecoded => {
  let pos = 0
  let begin: number | undefined
  let end: number | undefined
  let size: number | undefined
  let name: string | undefined
  let started = false

  while (pos < raw.length) {
    const lineStartPos = pos
    const nl = findLineEnd(raw, pos)
    const lineEnd = nl < 0 ? raw.length : nl
    const line = readHeaderLine(raw, pos, lineEnd)
    pos = nl < 0 ? raw.length : nl + 1
    if (line.startsWith('=ybegin ')) {
      const p = parseParams(line.slice(8))
      size = positiveInt(p.size)
      if (p.name) name = p.name
      started = true
      continue
    }
    if (started && line.startsWith('=ypart ')) {
      const p = parseParams(line.slice(7))
      const parsedBegin = positiveInt(p.begin)
      const parsedEnd = positiveInt(p.end)
      if (parsedBegin !== undefined && parsedEnd !== undefined && parsedBegin <= parsedEnd) {
        begin = parsedBegin
        end = parsedEnd
      }
      break
    }
    if (started) {
      pos = lineStartPos
      break
    }
  }
  if (!started) throw new Error('missing yEnc header')

  const out = new Uint8Array(Math.max(0, raw.length - pos))
  let outLen = 0
  let footer = ''
  let sawEnd = false
  let lineStart = true
  let escaped = false
  for (let i = pos; i < raw.length; i++) {
    const b = raw[i]!
    if (lineStart && b === 0x3d /* = */ && i + 6 <= raw.length && asciiDecoder.decode(raw.subarray(i, i + 6)) === '=yend ') {
      const nl = findLineEnd(raw, i)
      footer = readHeaderLine(raw, i + 6, nl < 0 ? raw.length : nl)
      sawEnd = true
      break
    }
    if (lineStart && b === 0x2e /* . */ && raw[i + 1] === 0x2e) {
      lineStart = false
      continue
    }
    if (b === 0x0d || b === 0x0a) {
      if (b === 0x0a) lineStart = true
      continue
    }
    lineStart = false
    if (escaped) {
      out[outLen++] = (b - 106) & 0xff
      escaped = false
    } else if (b === 0x3d /* = */) {
      escaped = true
    } else {
      out[outLen++] = (b - 42) & 0xff
    }
  }

  const data = out.subarray(0, outLen)
  const endParams = footer ? parseParams(footer) : {}
  const endSize = positiveInt(endParams.size)
  const sizeOk = endSize === undefined || endSize === data.length
  const expected = endParams.pcrc32 ?? endParams.crc32
  const crcOk = sawEnd && !escaped && sizeOk && (expected === undefined || (/^[0-9a-f]{1,8}$/i.test(expected) && crc32(data) === (parseInt(expected, 16) >>> 0)))
  return { data, begin, end, size, name, crcOk }
}

/** Match NZB file entries to non-pad torrent file indices by basename, or 1:1 when both have one file. */
export const matchNzbFiles = (nzbFiles: readonly NzbFile[], torrentFiles: TorrentFiles): Map<number, NzbFile> => {
  const realFiles = torrentFiles.files
    .map((file, index) => ({ ...file, index }))
    .filter((file) => !file.pad && file.size > 0)
  const matched = new Map<number, NzbFile>()
  if (nzbFiles.length === 1 && realFiles.length === 1) {
    matched.set(realFiles[0]!.index, nzbFiles[0]!)
    return matched
  }
  const byName = new Map<string, NzbFile>()
  for (const file of nzbFiles) {
    const key = baseName(file.name).toLowerCase()
    if (!byName.has(key)) byName.set(key, file)
  }
  for (const file of realFiles) {
    const found = byName.get(baseName(file.path).toLowerCase())
    if (found) matched.set(file.index, found)
  }
  return matched
}
