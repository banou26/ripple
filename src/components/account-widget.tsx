import { css } from '@emotion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ExternalLink, LogOut } from 'lucide-react'
import { useIntl } from 'react-intl'
import { ConnectButton } from '@fkn/lib/react'

import { MenuSurface } from './menu'
import type { Account } from '../torrent/use-account'
import {
  BORDER,
  BORDER_STRONG,
  CONTROL_BG,
  CONTROL_HOVER_BG,
  FOCUS_RING,
  OK,
  TEXT,
  TEXT_MUTED,
} from '../theme'

// @fkn/lib exports no settings URL: fkn.app/account is the settings page, which header-stats.tsx links too
const MANAGE_URL = 'https://fkn.app/account'

/**
 * Caps the busy label: `logout()` awaits the broker's handshake with no timeout and swallows its own error, so only
 * `info` going null says that it worked. Exported for the tests.
 */
export const LOGOUT_TIMEOUT = 8_000

// `min-height`: this takes the place of the ConnectButton's 140x38 iframe, and the header must not change height.
// `.who` at 100px on a phone keeps the tag narrower than Sign in to FKN, so the add field never folds as it appears.
const triggerStyle = css`
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding-block: 4px;
  padding-inline: 12px 8px;
  border-radius: 6px;
  border: 1px solid ${BORDER};
  background: ${CONTROL_BG};
  color: ${TEXT};
  font-family: inherit;
  cursor: pointer;

  .who {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 1px;
    line-height: 1.15;
    min-width: 0;
  }

  .name {
    font-size: 0.82rem;
    font-weight: 600;
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tier {
    font-size: 0.6rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .tier.premium { color: ${OK}; }
  .tier.free { color: ${TEXT_MUTED}; }

  .chevron {
    flex: none;
    width: 15px;
    height: 15px;
    color: ${TEXT_MUTED};
    transition: transform 120ms ease;
  }

  &:hover,
  &[aria-expanded='true'] {
    background: ${CONTROL_HOVER_BG};
    border-color: ${BORDER_STRONG};
  }

  &[aria-expanded='true'] .chevron { transform: rotate(180deg); }

  @media (max-width: 700px) {
    flex: 0 1 auto;
    min-width: 0;
    gap: 6px;
    padding-block: 4px;
    padding-inline: 8px 6px;

    .who { overflow: hidden; max-width: 100px; }
    .name { max-width: 100%; }
  }

  &:focus-visible {
    outline: none;
    box-shadow: 0 0 0 2px ${FOCUS_RING};
  }
`

const rowStyle = css`
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 4px;
  background: none;
  color: ${TEXT};
  font-family: inherit;
  font-size: 0.82rem;
  text-align: start;
  text-decoration: none;
  cursor: pointer;

  &:hover:not(:disabled),
  &:focus-visible {
    background: ${CONTROL_HOVER_BG};
    outline: none;
  }

  &:focus-visible { box-shadow: inset 0 0 0 2px ${FOCUS_RING}; }

  &:disabled {
    opacity: 0.45;
    cursor: default;
  }

  svg {
    flex: none;
    width: 15px;
    height: 15px;
    color: ${TEXT_MUTED};
  }
`

/** `account` is the page's one `useAccount()`, which the Inbound readout reads too, so the two never disagree. */
export const AccountWidget = ({ onToast, account }: { onToast: (message: string) => void, account: Account }) => {
  const intl = useIntl()
  const { info, ready, logout } = account
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  // a time and not a flag: a logout that failed says nothing, and a flag left set would take a later, unrelated null
  // for its own and say Disconnected
  const disconnectingSince = useRef(0)

  const close = useCallback(() => setOpen(false), [])

  // Also for a logout in another tab and a switch of account: left set, `open` would show the menu again as soon as an
  // account connects.
  useEffect(() => {
    if (info) return
    setOpen(false)
    setBusy(false)
    if (disconnectingSince.current && Date.now() - disconnectingSince.current <= LOGOUT_TIMEOUT) {
      disconnectingSince.current = 0
      onToast(intl.formatMessage({ id: 'Disconnected', defaultMessage: 'Disconnected' }))
    }
  }, [info, onToast, intl])

  const onDisconnect = async () => {
    disconnectingSince.current = Date.now()
    setBusy(true)
    try {
      await Promise.race([logout(), new Promise((resolve) => setTimeout(resolve, LOGOUT_TIMEOUT))])
    } finally {
      setBusy(false)
      setOpen(false)
    }
  }

  if (!ready) return <span className="account-pending" style={{ flex: 'none', width: 140, height: 38 }}/>
  if (!info) return <ConnectButton style={{ flex: 'none', width: 140, height: 38 }}/>

  const name = info.name || intl.formatMessage({ id: 'Account', defaultMessage: 'Account' })
  const tier = info.premium ? intl.formatMessage({ id: 'Premium', defaultMessage: 'Premium' }) : intl.formatMessage({ id: 'Free', defaultMessage: 'Free' })

  return (
    <>
      <button
        className="account-tag"
        css={triggerStyle}
        type="button"
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        // an aria-label replaces the content, so the tier has to be in it
        aria-label={intl.formatMessage({ id: 'FKN account: {name}, {tier}', defaultMessage: 'FKN account: {name}, {tier}' }, { name, tier })}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="who">
          <span className="name" dir="auto">{name}</span>
          <span className={`tier ${info.premium ? 'premium' : 'free'}`}>{tier}</span>
        </span>
        <ChevronDown className="chevron" aria-hidden="true"/>
      </button>
      {/* in the body: MenuSurface is fixed at viewport coordinates, and an ancestor with a transform, a filter or
          containment would become its containing block */}
      {open && createPortal(
        <MenuSurface placement={{ kind: 'under', of: trigger }} label={intl.formatMessage({ id: 'Account: {name}', defaultMessage: 'Account: {name}' }, { name })} onClose={close}>
          {/* an anchor, so it keeps middle click and shows its address in the status bar */}
          <a
            css={rowStyle}
            role="menuitem"
            tabIndex={-1}
            href={MANAGE_URL}
            target="_blank"
            rel="noreferrer"
            onClick={close}
          >
            <ExternalLink aria-hidden="true"/>
            <span className="text">{intl.formatMessage({ id: 'Manage account', defaultMessage: 'Manage account' })}</span>
          </a>
          {/* not "Log out": it clears the token of this site alone, and the fkn.app session stays */}
          <button
            css={rowStyle}
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={busy}
            onClick={() => { void onDisconnect() }}
          >
            <LogOut aria-hidden="true"/>
            <span className="text">{busy ? intl.formatMessage({ id: 'Disconnecting...', defaultMessage: 'Disconnecting...' }) : intl.formatMessage({ id: 'Disconnect', defaultMessage: 'Disconnect' })}</span>
          </button>
        </MenuSurface>,
        document.body,
      )}
    </>
  )
}
