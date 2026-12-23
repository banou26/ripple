import type { SaveLocation } from './library'

import { intl } from '../i18n'

export const ADD_DIALOG_KEY = 'ripple:add-dialog'

export type AddChoices = {
  /** File indices, as the engine numbers them. */
  files: number[]
  location: SaveLocation
  /** Off adds it held. */
  start: boolean
  sequential: boolean
  /** The head and tail of each wanted file. */
  firstLast: boolean
  topOfQueue: boolean
}

/** `index` is the engine's. The pads of a v2 or hybrid torrent are left out of the list. */
type Listed = { index: number }

export const defaultChoices = (
  { files, location }: { files: Listed[], location: SaveLocation },
): AddChoices => ({
  files: files.map((file) => file.index),
  location,
  start: true,
  sequential: false,
  firstLast: false,
  topOfQueue: false,
})

/** For what the person adds here and for a magnet link they open: a link through `/add` and a plugin's proposal always ask. */
export const dialogEnabled = (read: (key: string) => string | null): boolean => {
  try { return read(ADD_DIALOG_KEY) !== '0' } catch { return true }
}

/** `wanted` is left out when every file is selected: that says no selection, also for files not known yet. */
export const planFor = (choices: AddChoices, files: Listed[]): { wanted?: number[], firstLast?: boolean } => ({
  wanted: choices.files.length === files.length ? undefined : [...choices.files].sort((a, b) => a - b),
  firstLast: choices.firstLast,
})

/** libtorrent takes a torrent with every file skipped, which then sits at 0% like a stalled download. */
export const choicesProblem = (choices: AddChoices): string | null =>
  choices.files.length === 0 ? intl.formatMessage({ id: 'Choose at least one file.', defaultMessage: 'Choose at least one file.' }) : null

export const selectedBytes = (choices: AddChoices, files: { index: number, size: number }[]): number => {
  const chosen = new Set(choices.files)
  return files.reduce((total, file) => total + (chosen.has(file.index) ? file.size : 0), 0)
}

export const toggleFile = (choices: AddChoices, index: number): AddChoices => ({
  ...choices,
  files: choices.files.includes(index)
    ? choices.files.filter((i) => i !== index)
    : [...choices.files, index].sort((a, b) => a - b),
})

export const selectAll = (choices: AddChoices, files: Listed[]): AddChoices =>
  ({ ...choices, files: files.map((file) => file.index) })

export const selectNone = (choices: AddChoices): AddChoices => ({ ...choices, files: [] })
