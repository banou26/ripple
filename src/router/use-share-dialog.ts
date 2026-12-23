import type { ShareSubject } from '../torrent/torrent-file'
import type { Torrent } from '../torrent/types'

import { useCallback, useState } from 'react'
import { useIntl } from 'react-intl'

import { SYNCED_FILE_CAP } from '../torrent/library'
import { knownPrivate, shareableMagnet } from '../torrent/torrent-export'
import { readMagnet, readTorrentFile } from '../torrent/torrent-file'
import { contentFiles } from '../torrent/types'

/** What the share dialog says of a row. */
export const shareSubjectOf = async (t: Torrent): Promise<ShareSubject> => {
  // a row no engine runs has the list its library entry kept, cut at this many: a choice made in it would leave out the rest
  const cut = (t.state === 'missing' || t.state === 'starting') && t.files?.length === SYNCED_FILE_CAP
  const files = cut ? undefined : t.files
  return {
    magnet: (await shareableMagnet(t)) ?? '',
    name: t.name,
    size: t.size,
    // no pads, which a share link would offer to watch. The dialog names files by their ENGINE index, never their position.
    files: files ? contentFiles(files).map((f) => ({ name: f.name, size: f.size, index: f.index })) : null,
    // not the length: the list a library entry kept has no pads
    fileCount: (files?.at(-1)?.index ?? -1) + 1,
    private: t.private === true || await knownPrivate(t.infoHash),
  }
}

/** The dialog that makes a share link, of a row or of a magnet or .torrent given to it. */
export const useShareDialog = (showToast: (message: string) => void) => {
  const intl = useIntl()
  const [embedOpen, setEmbedOpen] = useState(false)
  const [shareSubject, setShareSubject] = useState<ShareSubject | null>(null)

  // The share dialog's two inputs are read in the page and never added: a person after a link did not ask for a download
  const shareMagnet = useCallback((raw: string) => {
    const subject = readMagnet(raw)
    if (!subject) { showToast(intl.formatMessage({ id: 'Not a magnet link', defaultMessage: 'Not a magnet link' })); return }
    setShareSubject(subject)
  }, [showToast, intl])

  const shareFiles = useCallback((files: Iterable<File>) => {
    const torrent = [...files].find((file) => /\.torrent$/i.test(file.name))
    if (!torrent) { showToast(intl.formatMessage({ id: 'That is not a .torrent file', defaultMessage: 'That is not a .torrent file' })); return }
    void (async () => {
      const subject = await readTorrentFile(new Uint8Array(await torrent.arrayBuffer()))
      if (!subject) { showToast(intl.formatMessage({ id: 'That .torrent could not be read', defaultMessage: 'That .torrent could not be read' })); return }
      setShareSubject(subject)
    })()
  }, [showToast, intl])

  const openEmbed = useCallback((subject: ShareSubject | null) => {
    setShareSubject(subject)
    setEmbedOpen(true)
  }, [])

  const closeEmbed = useCallback(() => {
    setShareSubject(null)
    setEmbedOpen(false)
  }, [])

  return { embedOpen, shareSubject, setShareSubject, shareMagnet, shareFiles, openEmbed, closeEmbed }
}
