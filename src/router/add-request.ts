import { intl } from '../i18n'
import { hexInfoHash, magnetInfoHash, magnetParam } from '../torrent/magnet'

export type AddRequest =
  | { ok: false, problem: string }
  | {
    ok: true
    magnet: string
    infoHash: string
    name: string
  }

const V1 = /^[0-9a-f]{40}$/
const V2 = /^[0-9a-f]{64}$/

const MAX_NAME = 300

// The name comes from a stranger and lands on a page asking for consent: a very long one would push the buttons out of view
const cleanName = (raw: string | undefined | null): string | undefined => {
  if (!raw) return undefined
  // control characters, bidi overrides and zero-width joiners can make the visible text differ from the actual text
  const stripped = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').trim()
  if (!stripped) return undefined
  return stripped.length > MAX_NAME ? stripped.slice(0, MAX_NAME) + '…' : stripped
}

/** The link's `name` goes in as the magnet's `dn`, so the dialog and the library's row show it before the metadata arrives. */
export const namedMagnet = (magnet: string, name: string | null): string => {
  const given = magnet.startsWith('magnet:?') && !magnetParam(magnet, 'dn') ? cleanName(name) : undefined
  return given ? `${magnet}&dn=${encodeURIComponent(given)}` : magnet
}

/** The site whose page opened this one, null for Ripple's own, for another app's and where the browser does not say. */
export const referringSite = (): string | null => {
  try {
    const { origin } = new URL(document.referrer)
    return origin === 'null' || origin === window.location.origin ? null : origin
  } catch { return null }
}

export const describeAddRequest = ({ magnet }: { magnet: string | null | undefined }): AddRequest => {
  if (!magnet) return { ok: false, problem: intl.formatMessage({ id: 'This link has no torrent in it.', defaultMessage: 'This link has no torrent in it.' }) }
  if (!magnet.startsWith('magnet:')) {
    return { ok: false, problem: intl.formatMessage({ id: 'This is not a magnet link.', defaultMessage: 'This is not a magnet link.' }) }
  }
  const infoHash = magnetInfoHash(magnet)
  if (!infoHash) {
    return { ok: false, problem: intl.formatMessage({ id: 'This magnet link has no info hash.', defaultMessage: 'This magnet link has no info hash.' }) }
  }
  if (!V1.test(hexInfoHash(infoHash)) && !V2.test(infoHash)) {
    return { ok: false, problem: intl.formatMessage({ id: 'This magnet link\'s info hash is malformed.', defaultMessage: 'This magnet link\'s info hash is malformed.' }) }
  }
  return {
    ok: true,
    magnet,
    infoHash,
    name: cleanName(magnetParam(magnet, 'dn')) ?? infoHash,
  }
}
