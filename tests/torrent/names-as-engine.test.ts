// The question about a torrent, the Share dialog and the copy of a torrent made here read its names in the page, while the
// library has the engine's. They have to be the same: people choose files by them, and a file is written where the engine
// then looks for it.
import type { TorrentFormat } from '../../src/torrent/make-torrent'
import type { PickedFile } from '../../src/torrent/walk-source'

import { createSession, offlineHost } from 'libtorrent-wasm'
import { expect, it } from 'vitest'

import { layoutFor } from '../../src/torrent/copy-source'
import { buildTorrent } from '../../src/torrent/create-source'
import { magnetParam } from '../../src/torrent/magnet'
import { contentFiles, PIECE_HASH_BYTES, plan } from '../../src/torrent/make-torrent'
import { readTorrentFile } from '../../src/torrent/torrent-file'

type Value = string | number | Uint8Array | Value[] | { [key: string]: Value }
const bencode = (value: Value): Buffer => {
  if (typeof value === 'number') return Buffer.from(`i${value}e`)
  if (typeof value === 'string' || value instanceof Uint8Array) {
    const bytes = Buffer.from(value as Uint8Array)
    return Buffer.concat([Buffer.from(`${bytes.length}:`), bytes])
  }
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')])
  return Buffer.concat([Buffer.from('d'), ...Object.keys(value).sort().flatMap((key) => [bencode(key), bencode(value[key]!)]), Buffer.from('e')])
}

const PIECE = 16_384
/** A torrent of these files, or of one file called `name` when there are none. */
const torrent = (info: { [key: string]: Value }) => {
  const total = Array.isArray(info.files) ? info.files.reduce<number>((sum, file) => sum + ((file as { length: number }).length), 0) : 1_000
  return new Uint8Array(bencode({ info: { ...(info.files ? {} : { length: total }), 'piece length': PIECE, pieces: new Uint8Array(20 * Math.ceil(total / PIECE)).fill(1), ...info } }))
}

/** Its files in the library, once the engine Ripple ships has it: the ones that are not padding, each with its number. */
const inLibrary = async (bytes: Uint8Array) => {
  const session = await createSession({ ...offlineHost(), enableDht: false, reserveListenPort: false })
  const handle = session.addTorrentFile(bytes.slice(), '/dl')
  for (let i = 0; i < 50 && !session.files(handle); i++) { session.tick(); session.popAlerts() }
  const { files } = session.files(handle)!
  session.destroy()
  return files.flatMap(({ path, pad }, index) => (pad ? [] : [`${index} ${path}`]))
}
const inPage = async (bytes: Uint8Array) => (await readTorrentFile(bytes))!.files!.map(({ name, index }) => `${index} ${name}`)

// 电影, 第一集.mkv and 第二集.mkv as a program on a Chinese Windows wrote them
const MKV = [0x2e, 0x6d, 0x6b, 0x76]
const GBK = {
  folder: Uint8Array.of(0xb5, 0xe7, 0xd3, 0xb0),
  one: Uint8Array.of(0xb5, 0xda, 0xd2, 0xbb, 0xbc, 0xaf, ...MKV),
  two: Uint8Array.of(0xb5, 0xda, 0xb6, 0xfe, 0xbc, 0xaf, ...MKV),
}
const OLDER = torrent({
  name: GBK.folder, 'name.utf-8': '电影',
  files: [
    { length: 10, path: [GBK.one], 'path.utf-8': ['第一集.mkv'] },
    { length: 20, path: [GBK.two], 'path.utf-8': ['第二集.mkv'] },
  ],
})
const filler = (length: number, at: number) =>
  ({ length, path: [`_____padding_file_${at}_if you see this file, please update to BitComet 0.85 or above____`] })

it.each([
  ['names in the maker\'s own encoding, with UTF-8 beside them', OLDER, ['0 电影/第一集.mkv', '1 电影/第二集.mkv']],
  ['BitComet\'s filler between the files', torrent({ name: 'Pack', files: [
    { length: 10_000, path: ['E01.mkv'] }, filler(6_384, 0), { length: 20_000, path: ['E02.mkv'] }, filler(12_768, 1), { length: 30_000, path: ['E03.mkv'] },
  ] }), ['0 Pack/E01.mkv', '2 Pack/E02.mkv', '4 Pack/E03.mkv']],
  ['letters that turn the reading direction', torrent({ name: 'Pack‮', files: [{ length: 10, path: ['‏Extras', 'Film.‮vkm.exe'] }] }), ['0 Pack/Extras/Film.vkm.exe']],
  ['one file whose name turns the direction', torrent({ name: 'Film.‮vkm.exe' }), ['0 Film.vkm.exe']],
  ['a slash inside a name', torrent({ name: 'AC/DC', files: [{ length: 10, path: ['a\\b.mp3'] }] }), ['0 ACDC/ab.mp3']],
  ['control letters, empty parts and dots', torrent({ name: 'Pa\tck', files: [{ length: 10, path: ['a\u0001b', '', '..', '.', '\u200e', 'c\n.mp3'] }] }), ['0 Pa_ck/a_b/_/_/_/_/c_.mp3']],
  ['names that differ only in the case of A to Z', torrent({ name: 'Pack', files: ['Read.Me.TXT', 'read.me.txt', 'READ.me.txt', 'read.me.1.TXT', 'É.txt', 'é.txt', '.env', '.ENV', 'make', 'Make', 'v1.0/make', 'V1.0/MAKE']
    .map((path) => ({ length: 10, path: path.split('/') })) }), [
    '0 Pack/Read.Me.TXT', '1 Pack/read.me.1.txt', '2 Pack/READ.me.2.txt', '3 Pack/read.me.1.1.TXT', '4 Pack/É.txt', '5 Pack/é.txt', '6 Pack/.env', '7 Pack/.1.ENV', '8 Pack/make',
    '9 Pack/Make.1', '10 Pack/v1.0/make', '11 Pack/V1.0/MAKE.1',
  ]],
  ['a file named as the folder beside it', torrent({ name: 'Pack', files: [['disc 1'], ['Disc 1', 'a', '01.flac'], ['disc 1', 'A']].map((path) => ({ length: 10, path })) }),
    ['0 Pack/disc 1.1', '1 Pack/Disc 1/a/01.flac', '2 Pack/disc 1/A.1']],
  ['a link, which has no size of its own', torrent({ name: 'Pack', files: [{ length: 10, path: ['a.txt'] }, { length: 0, attr: 'l', path: ['b.txt'], 'symlink path': ['a.txt'] }, { length: 10, path: ['c.txt'] }] }),
    ['0 Pack/a.txt', '1 Pack/b.txt', '2 Pack/c.txt']],
  ['a link in a v2 torrent, which says no length', new Uint8Array(bencode({ info: {
    name: 'Pack', 'meta version': 2, 'piece length': PIECE,
    'file tree': {
      'a.txt': { '': { length: 10, 'pieces root': new Uint8Array(32).fill(1) } },
      'b.txt': { '': { attr: 'l', 'symlink path': ['a.txt'] } },
      'c.txt': { '': { length: 10, 'pieces root': new Uint8Array(32).fill(2) } },
    },
  } })), ['0 Pack/a.txt', '2 Pack/b.txt', '3 Pack/c.txt']],
  ['a Persian name, whose joiner is a part of it', torrent({ name: 'نمی‌خواهم.mkv' }), ['0 نمی‌خواهم.mkv']],
])('reads %s as the library does', async (_, bytes, names) => {
  expect(await inLibrary(bytes)).toEqual(names)
  expect(await inPage(bytes)).toEqual(names)
}, 30_000)

it('hands on the name an older torrent has in UTF-8', async () => {
  expect(magnetParam((await readTorrentFile(OLDER))!.magnet, 'dn')).toBe('电影')
})

// Windows in Hebrew or Arabic starts some names it makes with U+200F, and a folder on Linux can hold README beside readme.
// Where a browser cannot open a pick again (Firefox, Safari), the files of a torrent made from one are copied into browser
// storage, and the engine shares that copy.
it.each((['v1', 'hybrid', 'v2'] as TorrentFormat[]).flatMap((format) => [
  [format, 'a file', '‏צילום מסך.png', [['‏צילום מסך.png']], true],
  [format, 'a folder', 'תמונות‏', [['‏צילום מסך.png'], ['a\\b.png']], false],
  [format, 'a folder with a tab in a name', 'Notes', [['README'], ['tab\there.txt']], false],
  [format, 'a folder with names that differ in case', 'Notes', [['README'], ['readme'], ['Sub', 'a.txt'], ['sub', 'A.txt']], false],
] as const))('copies a %s torrent of %s whose names the engine changes to where it looks', async (format, _, name, paths, single) => {
  const picked = paths.map((path): PickedFile => ({ path: [...path], size: 1_000, lastModified: 1, handle: new File([new Uint8Array(1_000)], 'picked') }))
  const planned = plan({ name, files: picked.map(({ path, size }) => ({ path, size })), single, format })
  const hashed = {
    pieces: new Uint8Array(planned.pieceCount * PIECE_HASH_BYTES).fill(3),
    fileHashes: contentFiles(planned).map(() => ({ root: new Uint8Array(32).fill(9), layer: [] })),
  }
  const built = await buildTorrent({ picked, hashed, options: { name, trackers: [], private: false, format }, single })
  const copied = (await layoutFor(built)).map(({ path }) => path)
  expect(copied.join(' ')).not.toMatch(/[‏\\]/)
  expect((await inLibrary(built.bytes)).map((file) => file.replace(/^\d+ /, ''))).toEqual(copied)
}, 30_000)
