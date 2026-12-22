import { cdp, server } from '@vitest/browser/context'
import { expect, it } from 'vitest'

import { fileInFolder } from '../../src/torrent/folder-file'

/**
 * The names a torrent's files get in a folder on the person's disk, asked of a real one, since the refusals are Chrome's
 * own: browser storage takes all of these. Nothing is made there: a refusal is a TypeError, and a name Chrome takes gives
 * a DOMException for the file that is not there. The refused ones are ASCII, since on Linux without the locale of
 * vite.config.ts Chrome cannot read any other name, and refuses none of them.
 */

/** The folder at `path` on this disk, as dropping it on the page gives it. */
const realFolder = async (path: string): Promise<FileSystemDirectoryHandle> => {
  const dropped = new Promise<FileSystemDirectoryHandle>((resolve, reject) => {
    document.addEventListener('dragover', (event) => event.preventDefault())
    document.addEventListener('drop', (event) => {
      event.preventDefault()
      const item = event.dataTransfer!.items[0] as unknown as { getAsFileSystemHandle: () => Promise<FileSystemDirectoryHandle> }
      item.getAsFileSystemHandle().then(resolve, reject)
    }, { once: true })
  })
  document.body.style.minHeight = '400px'
  const frame = window.frameElement!.getBoundingClientRect()
  const point = { x: frame.left + frame.width / 2, y: frame.top + frame.height / 4 }
  const data = { items: [], files: [path], dragOperationsMask: 1 }
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp().send('Input.dispatchDragEvent', { type, ...point, data })
  return dropped
}

const NAMES: Record<string, string> = {
  // taken as they are
  'Film.mkv': 'Film.mkv',
  '.nfo': '.nfo',
  '[Group] Show - 01 (1080p).mkv': '[Group] Show - 01 (1080p).mkv',
  'Film： the return.mkv': 'Film： the return.mkv',
  // refused
  'Film: the return.mkv': 'Film： the return.mkv',
  'Who is "it"? <1|2>*.mkv': 'Who is ＂it＂？ ＜1｜2＞＊.mkv',
  'Show ~Subtitle~': 'Show ～Subtitle～',
  'S.H.I.E.L.D.': 'S.H.I.E.L.D',
  ' Film .mkv ': 'Film .mkv',
  'Film\u0007.mkv': 'Film_.mkv',
  '...': '_',
  'Read me.url': 'Read me.url_',
  'desktop.ini': 'desktop.ini_',
  'Con.Air.1997.mkv': '_Con.Air.1997.mkv',
  'aux.lnk': '_aux.lnk_',
}

it('gives a file whose name Chrome refuses in the person\'s folder one it takes, and leaves any other as it is', async () => {
  const folder = await realFolder(`${server.config.root}/tests/torrent`)
  for (const [name, taken] of Object.entries(NAMES)) {
    const asked: string[] = []
    const watched = { getFileHandle: (each: string) => { asked.push(each); return folder.getFileHandle(each) } } as unknown as FileSystemDirectoryHandle
    await expect(fileInFolder(watched, name), name).rejects.toBeInstanceOf(DOMException)
    expect(asked.at(-1), name).toBe(taken)
  }
})
