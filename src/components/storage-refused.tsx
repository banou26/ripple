import { css } from '@emotion/react'
import { useIntl } from 'react-intl'
import { useRouteError } from 'react-router-dom'

import { SURFACE_BG, TEXT_MUTED, WARN } from '../theme'

const style = css`
  display: grid;
  gap: 4px;
  margin: 14px 16px;
  padding: 14px 18px;
  border-radius: 8px;
  border: 1px solid ${WARN};
  background: ${SURFACE_BG};

  strong { color: ${WARN}; font-size: 0.95rem; }
  span { color: ${TEXT_MUTED}; font-size: 0.85rem; line-height: 1.6; }
`

/**
 * In place of any page, where the browser lets Ripple keep nothing at all. Firefox with site data blocked throws a
 * SecurityError at the first BroadcastChannel, localStorage or IndexedDB (measured in 151), so no page gets as far as
 * the engine that would say so. Every other error goes on to the router.
 */
export const StorageRefused = () => {
  const intl = useIntl()
  const error = useRouteError()
  if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error
  return (
    <div css={style} role="alert">
      <strong>{intl.formatMessage({ id: 'Ripple can\'t run in this window', defaultMessage: 'Ripple can\'t run in this window' })}</strong>
      <span>{intl.formatMessage({ id: 'Open Ripple in a normal window, with site storage allowed.', defaultMessage: 'Open Ripple in a normal window, with site storage allowed.' })}</span>
    </div>
  )
}
