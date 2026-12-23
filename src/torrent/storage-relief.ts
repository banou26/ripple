import type { SaveLocation } from './library'

import { intl } from '../i18n'

// Chromium caps the headroom at 10 GiB whatever the disk (measured with 2.8 TiB free) and refused
// `navigator.storage.persist()` every time, so every route here moves bytes off the origin.
//
// Choosing a folder alone frees nothing: auto-save copies finished downloads there and keeps Ripple's own copy. They
// move only once the save location is `folder`.

export type StorageRelief =
  /** This browser cannot grant a folder at all, so removing torrents really is the only lever. */
  | { kind: 'none' }
  /** No folder has ever been chosen. */
  | { kind: 'choose' }
  /** A folder is live, but finished downloads are being COPIED there rather than moved. */
  | { kind: 'move', folderName: string }
  /** The folder is remembered and its permission is not currently granted, so nothing can move. */
  | { kind: 'allow', folderName: string }
  /** Already moving finished downloads out. Nothing further to offer. */
  | { kind: 'settled', folderName: string }

export const storageRelief = (
  { supported, folderName, permitted, defaultLocation }: {
    supported: boolean
    folderName: string | undefined
    permitted: boolean
    defaultLocation: SaveLocation
  },
): StorageRelief => {
  if (!supported) return { kind: 'none' }
  if (!folderName) return { kind: 'choose' }
  // before the location check: while the grant is lapsed nothing can move, whatever the setting says
  if (!permitted) return { kind: 'allow', folderName }
  if (defaultLocation !== 'folder') return { kind: 'move', folderName }
  return { kind: 'settled', folderName }
}

/** No label may promise more room: every action moves bytes out from under the limit, and none moves the limit. */
export const reliefOffer = (relief: StorageRelief): { detail: string | null, action: string | null } => {
  switch (relief.kind) {
    case 'none':
    case 'settled':
      return { detail: intl.formatMessage({ id: 'Removing a torrent frees its files.', defaultMessage: 'Removing a torrent frees its files.' }), action: null }
    case 'choose':
      return { detail: null, action: intl.formatMessage({ id: 'Choose a folder and move finished downloads there', defaultMessage: 'Choose a folder and move finished downloads there' }) }
    case 'move':
      return { detail: null, action: intl.formatMessage({ id: 'Move finished downloads to {folder}', defaultMessage: 'Move finished downloads to {folder}' }, { folder: relief.folderName }) }
    case 'allow':
      return { detail: null, action: intl.formatMessage({ id: 'Allow {folder}', defaultMessage: 'Allow {folder}' }, { folder: relief.folderName }) }
  }
}
