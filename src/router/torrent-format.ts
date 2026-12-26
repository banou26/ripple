import type { IntlShape } from 'react-intl'

import type { Torrent } from '../torrent/types'

import { defineMessages } from 'react-intl'

import { intl } from '../i18n'
import { heldBytes } from '../torrent/downloaded-ranges'
import { chosenFiles, leavesFilesOut } from '../torrent/types'
import { writeDuration } from '../torrent/uptime'
import { getHumanReadableSpeed } from '../utils/bytes'

export const STATE_LABEL = defineMessages<Torrent['state']>({
  downloading: { id: 'Downloading', defaultMessage: 'Downloading' },
  seeding: { id: 'Seeding', defaultMessage: 'Seeding' },
  paused: { id: 'Paused', defaultMessage: 'Paused' },
  queued: { id: 'Queued', defaultMessage: 'Queued' },
  waiting: { id: 'Waiting for Wi-Fi', defaultMessage: 'Waiting for Wi-Fi' },
  completed: { id: 'Completed', defaultMessage: 'Completed' },
  error: { id: 'Error', defaultMessage: 'Error' },
  missing: { id: 'Files missing', defaultMessage: 'Files missing' },
  retrying: { id: 'Retrying', defaultMessage: 'Retrying' },
  checking: { id: 'Checking', defaultMessage: 'Checking' },
  starting: { id: 'Starting', defaultMessage: 'Starting' },
})

export const speed = (bps: number): string => getHumanReadableSpeed(bps, true)

/** Held bytes count whole pieces, as the Files tab does. Undefined when no file is left out. */
export const chosenBytes = (t: Torrent): { done: number, size: number } | undefined => {
  if (!leavesFilesOut(t)) return undefined
  const files = chosenFiles(t)
  const { bitfield } = t
  return {
    size: files.reduce((sum, f) => sum + f.size, 0),
    done: files.reduce((sum, f) => sum + (bitfield && f.offset !== undefined ? heldBytes(bitfield, { offset: f.offset, size: f.size }) : 0), 0),
  }
}

export const withWhole = (words: IntlShape, size: string, whole: string): string =>
  words.formatMessage({ id: '{size} ({whole})', defaultMessage: '{size} ({whole})' }, { size, whole })

/** Unknown renders a hyphen, since a zero would be a claim. */
export const relativeDay = (ms: number | undefined, now = Date.now()): string => {
  if (!ms) return '-'
  const days = (now - ms) / 86_400_000
  if (days < 1) return writeDuration({ hours: Math.max(1, Math.round(days * 24)) })
  if (days < 7) return writeDuration({ days: Math.round(days) })
  const d = new Date(ms)
  return intl.formatDate(
    d,
    d.getFullYear() === new Date(now).getFullYear()
      ? { month: 'short', day: 'numeric' }
      : { year: '2-digit', month: 'short', day: 'numeric' },
  )
}

export const retryLine = (t: Torrent, retry: NonNullable<Torrent['retry']>): string => {
  // `stopped` means the engine has it stopped and Ripple did not ask for that. An actual error comes in `retry.message`.
  const stalled = retry.reason === 'stalled'
    ? (t.peers > 0
      ? intl.formatMessage({ id: 'Peers stopped sending data', defaultMessage: 'Peers stopped sending data' })
      : intl.formatMessage({ id: 'Not connected to any peers', defaultMessage: 'Not connected to any peers' }))
    : intl.formatMessage({ id: 'Stopped unexpectedly', defaultMessage: 'Stopped unexpectedly' })
  const reason = retry.message ?? stalled
  const wait = retry.retryInSeconds <= 0
    ? intl.formatMessage({ id: 'retrying now', defaultMessage: 'retrying now' })
    : intl.formatMessage({ id: 'retrying in {time}', defaultMessage: 'retrying in {time}' }, {
      time: retry.retryInSeconds < 60
        ? writeDuration({ seconds: retry.retryInSeconds })
        : writeDuration({ minutes: Math.ceil(retry.retryInSeconds / 60) }),
    })
  return `${reason} · ${wait}`
}

/**
 * U+2068 and U+2069 around a name, so a right-to-left name keeps the sentence in order and a U+202E in a name
 * someone sent turns only the name.
 */
export const isolated = (name: string) => `\u2068${name}\u2069`
