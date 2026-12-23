import { css } from '@emotion/react'
import { useCallback, useRef, useState } from 'react'
import { useIntl } from 'react-intl'

import { CONFIRM_REMOVE_KEY, setSetting } from '../torrent/settings-sync'
import { Modal } from './modal'
import {
  BORDER,
  BORDER_STRONG,
  CONTROL_BG,
  CONTROL_HOVER_BG,
  DANGER,
  EMPHASIS,
  FOCUS_RING,
  SURFACE_BG,
  TEXT,
  TEXT_MUTED,
} from '../theme'

export type ConfirmRequest = {
  title: string
  body: string
  confirmLabel: string
  rememberKey?: string
  tone?: 'danger' | 'normal'
}

export const confirmStyle = css`
  color: ${TEXT};
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  max-width: min(460px, calc(100vw - 32px));
  width: 100%;

  .card {
    box-sizing: border-box;
    width: 100%;
    padding: 20px;
    border-radius: 8px;
    background: ${SURFACE_BG};
    border: 1px solid ${BORDER_STRONG};
  }

  h2 {
    margin: 0 0 8px;
    font-size: 1.05rem;
    font-weight: 700;
    overflow-wrap: anywhere;
  }

  p {
    margin: 0;
    font-size: 0.88rem;
    line-height: 1.5;
    color: ${TEXT_MUTED};
    overflow-wrap: anywhere;
  }

  label {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 14px;
    font-size: 0.82rem;
    color: ${TEXT_MUTED};
    cursor: pointer;
    user-select: none;

    input {
      cursor: pointer;
      accent-color: ${EMPHASIS};
    }
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 18px;

    button {
      font-family: inherit;
      font-size: 0.85rem;
      font-weight: 600;
      padding: 8px 14px;
      border-radius: 6px;
      cursor: pointer;
      border: 1px solid ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT};
      transition: background 120ms ease, border-color 120ms ease;

      &:hover {
        background: ${CONTROL_HOVER_BG};
      }

      &.danger {
        border-color: ${DANGER};
        color: ${DANGER};
      }

      &:focus-visible {
        outline: 2px solid ${FOCUS_RING};
        outline-offset: 2px;
      }
    }
  }

  @media (max-width: 480px) {
    .actions {
      flex-direction: column-reverse;

      button {
        width: 100%;
      }
    }
  }
`

const remembered = (key?: string) => {
  if (!key) return false
  try { return localStorage.getItem(key) === 'skip' } catch { return false }
}

const remember = (key?: string) => {
  if (!key) return
  try { localStorage.setItem(key, 'skip') } catch {}
}

/**
 * Returns [confirm, element]: render the element once. While `confirmOpen`, the page's window-level handlers (paste,
 * drag, keydown) must stand down, since the inert page behind a modal does not stop those.
 */
export const useConfirm = () => {
  const intl = useIntl()
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  const [dontAsk, setDontAsk] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const settle = useRef<((ok: boolean) => void) | null>(null)

  const confirm = useCallback((next: ConfirmRequest) => {
    if (remembered(next.rememberKey)) return Promise.resolve(true)
    setDontAsk(false)
    setRequest(next)
    return new Promise<boolean>((resolve) => { settle.current = resolve })
  }, [])

  const close = useCallback((ok: boolean) => {
    if (ok && dontAsk) {
      if (request?.rememberKey === CONFIRM_REMOVE_KEY) void setSetting('confirmRemove', true)
      else remember(request?.rememberKey)
    }
    setRequest(null)
    settle.current?.(ok)
    settle.current = null
  }, [dontAsk, request])

  const element = request
    ? (
      <Modal
        labelledBy="confirm-title"
        onClose={() => close(false)}
        // named, since with a remember key the first focusable one is the checkbox
        initialFocus={cancelRef}
      >
        <div css={confirmStyle}>
        <div className="card">
          <h2 id="confirm-title">{request.title}</h2>
          <p>{request.body}</p>
          {!!request.rememberKey && (
            <label>
              <input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />
              {intl.formatMessage({ id: 'Don\'t ask again', defaultMessage: 'Don\'t ask again' })}
            </label>
          )}
          <div className="actions">
            {/* the focus starts here, so a stray Enter confirms nothing */}
            <button type="button" ref={cancelRef} onClick={() => close(false)}>
              {intl.formatMessage({ id: 'Cancel', defaultMessage: 'Cancel' })}
            </button>
            <button
              type="button"
              className={request.tone === 'danger' ? 'danger' : ''}
              onClick={() => close(true)}
            >
              {request.confirmLabel}
            </button>
          </div>
        </div>
        </div>
      </Modal>
    )
    : null

  return { confirm, confirmElement: element, confirmOpen: request != null }
}
