/**
 * What to ask Chrome for in place of a name it refuses, in turn. A `_` is for a name refused whole: for its end
 * (`.url`), for its start (`Con.Air.mkv`, since CON is a device on Windows), or for both.
 */
const standIns = (name: string): string[] => {
  const clean = name
    // the full width twin of each. On Windows a ~ is refused inside a short name too (01~02.mkv)
    .replace(/["*:<>?\\|~]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0))
    .replace(/[\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}]/gu, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '')
  return [clean, `${clean}_`, `_${clean}`, `_${clean}_`]
}

/** Chrome answers a TypeError to a name it refuses. */
const opened = async <H>(name: string, open: (name: string) => Promise<H>): Promise<H> => {
  let refused: unknown
  for (const each of [name, ...standIns(name)]) {
    try {
      return await open(each)
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      refused = error
    }
  }
  throw refused
}

/**
 * The file at a torrent's path in the person's folder. Chrome refuses some names there that it takes in browser storage
 * (a web shortcut, a colon, a dot at the end), and each gets the same stand-in every time, so whatever writes, reads or
 * checks a file there goes through here.
 */
export const fileInFolder = async (root: FileSystemDirectoryHandle, path: string, create = false): Promise<FileSystemFileHandle> => {
  const parts = path.split('/').filter(Boolean)
  const file = parts.pop()
  if (!file) throw new Error('empty file path')
  let dir = root
  for (const part of parts) dir = await opened(part, (name) => dir.getDirectoryHandle(name, { create }))
  return opened(file, (name) => dir.getFileHandle(name, { create }))
}
