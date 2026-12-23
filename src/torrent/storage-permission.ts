// `navigator.storage.persist()` differs by engine, so the label names no number and promises no prompt. Chrome 151
// refused every time, with no prompt and the quota at a flat 10 GiB. Firefox asks, and a grant moved the quota from 12 GB
// to 3.97 TB on an 8.03 TB device.

import { intl } from '../i18n'

/** 'prompt' also stands for an engine that cannot be asked: `@banou/ponyfill` answers it there. */
export type PersistPermission = PermissionState

export type PersistState = {
  persisted: boolean
  permission: PersistPermission
  /** An ask made this session, whether or not a prompt was shown. */
  attempted: boolean
  /** Null when no ask was made. */
  granted: boolean | null
}

export type PersistOffer = {
  kind:
    | 'ask'
    | 'asked-and-refused'
    | 'none'
  action: string | null
}

const askLabel = () => intl.formatMessage({ id: 'Ask for more room', defaultMessage: 'Ask for more room' })

export const persistOffer = ({ persisted, permission, attempted, granted }: PersistState): PersistOffer => {
  if (persisted) return { kind: 'none', action: null }
  // before the refusal below: someone who said no to Firefox's prompt ends up here too
  if (permission === 'denied') return { kind: 'none', action: null }
  // Chromium's case: refused with no prompt, and asking again would get the same answer
  if (attempted && !granted) return { kind: 'asked-and-refused', action: null }
  return { kind: 'ask', action: askLabel() }
}

/** `actionable` is false where pressing could raise no prompt: the caller then disables the control, not hides it. */
export type PersistControl = { label: string, hint: string | null, on: boolean, actionable: boolean }

export const persistControl = (state: PersistState): PersistControl => {
  const offer = persistOffer(state)
  if (state.persisted) return { label: intl.formatMessage({ id: 'Persistent', defaultMessage: 'Persistent' }), hint: null, on: true, actionable: false }
  if (state.permission === 'denied') {
    return { label: intl.formatMessage({ id: 'Blocked', defaultMessage: 'Blocked' }), hint: intl.formatMessage({ id: 'Turned off in the browser settings', defaultMessage: 'Turned off in the browser settings' }), on: false, actionable: false }
  }
  if (offer.kind === 'asked-and-refused') return { label: intl.formatMessage({ id: 'Not granted', defaultMessage: 'Not granted' }), hint: null, on: false, actionable: false }
  return { label: offer.action ?? askLabel(), hint: null, on: false, actionable: true }
}
