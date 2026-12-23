import { File as FileIcon, FilePlay, Folder } from 'lucide-react'

import { glyphFor } from '../torrent/thumbnail'

const ICON = { video: FilePlay, file: FileIcon, folder: Folder }

export const FileGlyph = ({ name, files }: { name: string, files?: readonly { name: string, pad?: boolean }[] }) => {
  const { kind, ext } = glyphFor(name, files)
  const Icon = ICON[kind]
  return (
    <>
      <Icon/>
      {ext && <span className="ext" aria-hidden="true">{ext}</span>}
    </>
  )
}
