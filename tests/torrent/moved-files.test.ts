import type { Film, Places } from '../../src/torrent/moved-files'

import { expect, it } from 'vitest'

import { findFilms, locate } from '../../src/torrent/moved-files'
import { personFolder } from '../utils/person-folder'

/** A file of `size` bytes. */
const sized = (size: number) => new Uint8Array(size)
const film = (...files: [path: string, size: number][]): Film => ({ files: files.map(([path, size], index) => ({ index, path, size })) })
/** Each place found, as the path it is at. */
const paths = (found?: Places | string) => (typeof found === 'object' ? Object.fromEntries(Object.entries(found).map(([index, at]) => [index, (at as unknown as { path: string }).path])) : found)
const search = async (folders: { handle: FileSystemDirectoryHandle }[], ...films: Film[]) =>
  (await findFilms(folders.map(({ handle }) => handle), films)).map(paths)

it('finds a film renamed, and one sorted into sub folders, by its size', async () => {
  const folder = personFolder({ 'Dune (2021).mkv': sized(700), 'Films/Sci-Fi/Arrival.mkv': sized(800), 'Notes.txt': sized(10) })
  expect(await search([folder], film(['Dune.mkv', 700]), film(['Arrival.mkv', 800]))).toEqual([{ 0: 'Dune (2021).mkv' }, { 0: 'Films/Sci-Fi/Arrival.mkv' }])
})

it('tells two films of one size apart by their names, and takes the first when no name fits', async () => {
  const folder = personFolder({ 'Old/Other.mkv': sized(700), 'Sorted/Dune.mkv': sized(700) })
  expect(await search([folder], film(['Dune.mkv', 700]), film(['Gone.mkv', 700]))).toEqual([{ 0: 'Sorted/Dune.mkv' }, { 0: 'Old/Other.mkv' }])
})

it('gives no file of a pack twice, nor one the pack has where it was, though both folders lead to it', async () => {
  const folder = personFolder({ 'Show/e1.mkv': sized(50), 'New/first.mkv': sized(50), 'New/second.mkv': sized(50) })
  const inside = { handle: await folder.handle.getDirectoryHandle('New') }
  const pack = film(['Show/e1.mkv', 50], ['Show/e2.mkv', 50], ['Show/e3.mkv', 50])
  expect(await search([folder, inside], pack)).toEqual([{ 1: 'New/first.mkv', 2: 'New/second.mkv' }])
  folder.files.delete('New/second.mkv')
  expect(await search([folder, inside], pack)).toEqual(['missing'])
})

it('takes no file Chrome is still writing, and none longer or shorter', async () => {
  const folder = personFolder({ 'Dune.mkv.crswap': sized(700), 'Longer.mkv': sized(701), 'Shorter.mkv': sized(699) })
  expect(await search([folder], film(['Dune.mkv', 700]))).toEqual(['missing'])
})

it('says a film is missing only when every folder could be read', async () => {
  const [one, other] = [personFolder({ 'Here.mkv': sized(800) }), personFolder()]
  // as before the person allows it, and as an unplugged drive leaves it
  for (const refuses of ['NotAllowedError', 'NotFoundError']) {
    other.refuses = () => refuses
    expect(await search([one, other], film(['Gone.mkv', 700]), film(['There.mkv', 800]))).toEqual(['unknown', { 0: 'Here.mkv' }])
  }
  // unplugged while it was gone through
  let listed = 0
  other.refuses = (path) => (path === '' && ++listed > 1 ? 'NotFoundError' : undefined)
  expect(await search([one, other], film(['Gone.mkv', 700]))).toEqual(['unknown'])
  other.refuses = () => undefined
  expect(await search([one, other], film(['Gone.mkv', 700]))).toEqual(['missing'])
  // where one was found before, in a file another program keeps to itself now
  const found = { ...film(['Gone.mkv', 800]), places: { 0: await one.handle.getFileHandle('Here.mkv') } }
  one.refuses = (path) => (path === 'Here.mkv' ? 'NotReadableError' : undefined)
  expect(await search([one, other], found)).toEqual(['unknown'])
})

it('goes through no folder when every film is where it was', async () => {
  const [one, other] = [personFolder({ 'Dune.mkv': sized(700), 'Moved/there.mkv': sized(60) }), personFolder({ 'Arrival.mkv': sized(800), 'Else.mkv': sized(9) })]
  const place = await (await one.handle.getDirectoryHandle('Moved')).getFileHandle('there.mkv')
  expect(await search([one, other], film(['Dune.mkv', 700]), film(['Arrival.mkv', 800]), { ...film(['Before.mkv', 60]), places: { 0: place } })).toEqual([{}, {}, {}])
  expect([...one.opened, ...other.opened].sort()).toEqual(['Arrival.mkv', 'Dune.mkv', 'Moved/there.mkv'])
})

it('tells of a film back at its path, as another may have taken its name since it was found elsewhere', async () => {
  const folder = personFolder({ 'Dune.mkv': sized(700), 'Dune (2021).mkv': sized(700) })
  const found = { ...film(['Dune.mkv', 700]), places: { 0: await folder.handle.getFileHandle('Dune (2021).mkv') } }
  expect(await search([folder], found)).toEqual([{}])
  folder.files.delete('Dune (2021).mkv')
  expect(await search([folder], found)).toEqual([{ 0: 'Dune.mkv' }])
})

it('goes through the folders once for all the films of a search, and for one search at a time', async () => {
  const folder = personFolder({ 'Dune (2021).mkv': sized(700), 'Arrival (2016).mkv': sized(800) })
  const { entries } = folder.handle as unknown as { entries: () => AsyncIterable<[string, unknown]> }
  let [walks, now, most] = [0, 0, 0]
  Object.assign(folder.handle, {
    entries: async function* () {
      walks++
      most = Math.max(most, ++now)
      await new Promise((resolve) => setTimeout(resolve, 5))
      yield* entries()
      now--
    },
  })
  const both = [film(['Dune.mkv', 700]), film(['Arrival.mkv', 800])]
  expect(await Promise.all([search([folder], ...both), search([folder], both[1]!)])).toEqual([[{ 0: 'Dune (2021).mkv' }, { 0: 'Arrival (2016).mkv' }], [{ 0: 'Arrival (2016).mkv' }]])
  expect([walks, most]).toEqual([2, 1])
})

it('ends in a folder with a link back to itself', async () => {
  const folder = personFolder({ 'Dune (2021).mkv': sized(700) })
  let entered = 0
  const link = { kind: 'directory', entries: async function* (): AsyncGenerator<[string, unknown]> { if (++entered < 100) yield ['loop', link] } }
  Object.assign(folder.handle, { entries: async function* () { yield ['loop', link]; yield ['Dune (2021).mkv', await folder.handle.getFileHandle('Dune (2021).mkv')] } })
  expect(await search([folder], film(['Dune.mkv', 700]))).toEqual([{ 0: 'Dune (2021).mkv' }])
  expect(entered).toBeLessThan(20)
})

it('reads a film at its place, else at its path in the first folder with all of it', async () => {
  const [one, two, three] = [personFolder({ 'Dune.mkv': sized(10) }), personFolder({ 'Dune.mkv': sized(700) }), personFolder({ 'Dune.mkv': sized(700), 'Moved.mkv': sized(700) })]
  const folders = [one.handle, two.handle, three.handle]
  const place = await three.handle.getFileHandle('Moved.mkv')
  const at = async (given?: FileSystemFileHandle) => {
    const found = await locate(folders, { path: 'Dune.mkv', size: 700 }, given) as unknown as { folder: unknown, path: string }
    return [found.folder === three ? 'three' : found.folder === two ? 'two' : 'one', found.path]
  }
  expect(await at(place)).toEqual(['three', 'Moved.mkv'])
  three.files.delete('Moved.mkv')
  expect(await at(place)).toEqual(['two', 'Dune.mkv'])
  two.refuses = () => 'NotAllowedError'
  expect(await at()).toEqual(['three', 'Dune.mkv'])
  three.files.clear()
  await expect(locate(folders, { path: 'Dune.mkv', size: 700 })).rejects.toThrow('refused')
  two.refuses = () => undefined
  two.files.clear()
  expect(await locate(folders, { path: 'Dune.mkv', size: 700 })).toBeNull()
})
