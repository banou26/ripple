/**
 * A folder on the person's disk as Chrome hands it over. A handle is a path: it reads whatever file is there now, none once
 * that one was renamed, and is the same entry as any other handle of its path.
 */
export type PersonFolder = {
  handle: FileSystemDirectoryHandle
  /** What is on the disk, by path. */
  files: Map<string, Uint8Array>
  /** Writes a file as another program would, at a later time than any before. */
  write: (path: string, bytes: Uint8Array) => void
  rename: (from: string, to: string) => void
  /** The error a call about a path answers with, '' for the folder: `NotAllowedError` as one not allowed, `NotFoundError` as one gone itself. */
  refuses: (path: string) => string | undefined
  /** The path of each file opened, in order. */
  opened: string[]
}

type Entry = { folder?: PersonFolder, path?: string }

export const personFolder = (files: Record<string, Uint8Array> = {}): PersonFolder => {
  const written = new Map<string, number>()
  let now = 1_000
  const folder: PersonFolder = {
    handle: null as unknown as FileSystemDirectoryHandle,
    files: new Map(Object.entries(files)),
    write: (path, bytes) => {
      folder.files.set(path, bytes)
      written.set(path, ++now)
    },
    rename: (from, to) => {
      const bytes = folder.files.get(from)
      if (!bytes) throw new Error(`nothing at ${from}`)
      folder.files.delete(from)
      folder.files.set(to, bytes)
      written.set(to, written.get(from) ?? 0)
    },
    refuses: () => undefined,
    opened: [],
  }
  const allowed = (path: string) => { const error = folder.refuses(path); if (error) throw new DOMException('refused', error) }
  const entry = (path: string) => ({
    folder,
    path,
    name: path.split('/').at(-1),
    isSameEntry: async (other: Entry) => other.folder === folder && other.path === path,
  })
  const file = (path: string) => ({
    ...entry(path),
    kind: 'file',
    getFile: async () => {
      allowed(path)
      const bytes = folder.files.get(path)
      if (!bytes) throw new DOMException(path, 'NotFoundError')
      folder.opened.push(path)
      return new File([bytes as Uint8Array<ArrayBuffer>], path, { lastModified: written.get(path) ?? 0 })
    },
  })
  const isDirectory = (path: string) => [...folder.files.keys()].some((each) => each.startsWith(path + '/'))
  const directory = (at: string): object => {
    const under = at && at + '/'
    const names = () => new Set([...folder.files.keys()].filter((path) => path.startsWith(under)).map((path) => path.slice(under.length).split('/')[0]!))
    const open = (name: string) => (isDirectory(under + name) ? directory(under + name) : file(under + name))
    return {
      ...entry(at),
      kind: 'directory',
      keys: async function* () { allowed(at); yield* names() },
      values: async function* () { allowed(at); for (const name of names()) yield open(name) },
      entries: async function* () { allowed(at); for (const name of names()) yield [name, open(name)] },
      getDirectoryHandle: async (name: string) => {
        allowed(under + name)
        if (isDirectory(under + name)) return directory(under + name)
        throw new DOMException(name, folder.files.has(under + name) ? 'TypeMismatchError' : 'NotFoundError')
      },
      getFileHandle: async (name: string) => {
        allowed(under + name)
        if (folder.files.has(under + name)) return file(under + name)
        throw new DOMException(name, isDirectory(under + name) ? 'TypeMismatchError' : 'NotFoundError')
      },
    }
  }
  folder.handle = directory('') as FileSystemDirectoryHandle
  return folder
}
