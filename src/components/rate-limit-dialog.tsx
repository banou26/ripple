import { css } from '@emotion/react'
import { useMemo, useRef, useState } from 'react'
import { useIntl } from 'react-intl'

import { Modal } from './modal'
import { UNLIMITED, formatLimit, limitInputValue, lowLimitWarning, parseLimit, type RateDirection } from '../torrent/rate-limits'
import {
  BORDER,
  BORDER_INTERACTIVE,
  BORDER_STRONG,
  CONTROL_BG,
  CONTROL_HOVER_BG,
  DANGER,
  EMPHASIS,
  EMPHASIS_HOVER,
  FOCUS_RING,
  SUNKEN_BG,
  SURFACE_BG,
  TEXT,
  TEXT_MUTED,
  TEXT_ON_LIGHT,
  WARN,
} from '../theme'

const style = css`
  color: ${TEXT};
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  max-width: 460px;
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
    margin: 0 0 4px;
    font-size: 1.05rem;
    font-weight: 700;
  }

  .subject {
    margin: 0 0 14px;
    font-size: 0.82rem;
    color: ${TEXT_MUTED};
    overflow-wrap: anywhere;
  }

  .field {
    display: flex;
    align-items: center;
    gap: 8px;

    input[type='number'] {
      font-family: inherit;
      font-size: 0.9rem;
      width: 9rem;
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid ${BORDER_INTERACTIVE};
      background: ${SUNKEN_BG};
      color: ${TEXT};

      &:disabled {
        opacity: 0.45;
      }

      &:focus-visible {
        outline: 2px solid ${FOCUS_RING};
        outline-offset: 1px;
      }
    }

    .unit {
      font-size: 0.85rem;
      color: ${TEXT_MUTED};
    }
  }

  .check {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    font-size: 0.82rem;
    color: ${TEXT_MUTED};
    cursor: pointer;
    user-select: none;

    input {
      cursor: pointer;
      accent-color: ${EMPHASIS};
    }
  }

  .note, .warning {
    margin: 12px 0 0;
    font-size: 0.8rem;
    line-height: 1.5;
    color: ${WARN};
  }

  .problem {
    margin: 12px 0 0;
    font-size: 0.8rem;
    line-height: 1.5;
    color: ${DANGER};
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

      &.primary {
        background: ${EMPHASIS};
        border-color: ${EMPHASIS};
        color: ${TEXT_ON_LIGHT};

        &:hover:not(:disabled) {
          background: ${EMPHASIS_HOVER};
          border-color: ${EMPHASIS_HOVER};
          color: ${TEXT_ON_LIGHT};
        }
      }

      &:disabled {
        opacity: 0.5;
        cursor: not-allowed;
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

export type RateLimitRequest = {
  title: string
  direction?: RateDirection
  subject?: string
  value?: number
  note?: string | null
}

export const RateLimitDialog = (
  { title, direction = 'down', subject, value, note, onCancel, onApply }: RateLimitRequest & {
    onCancel: () => void
    onApply: (bytesPerSecond: number) => void
  },
) => {
  const intl = useIntl()
  const [text, setText] = useState(() => limitInputValue(value))
  const [unlimited, setUnlimited] = useState(() => !(typeof value === 'number' && value > UNLIMITED))
  const input = useRef<HTMLInputElement>(null)

  const parsed = useMemo(() => (unlimited ? UNLIMITED : parseLimit(text)), [unlimited, text])
  // null is no usable number, an empty field included: only the checkbox takes the limit off
  const problem = parsed === null
    ? intl.formatMessage({ id: 'Enter a speed in kB/s, or tick Unlimited.', defaultMessage: 'Enter a speed in kB/s, or tick Unlimited.' })
    : null
  const lowWarning = parsed === null ? null : lowLimitWarning(parsed, direction, intl)

  const apply = () => {
    if (parsed === null) return
    onApply(parsed)
  }

  return (
    <Modal labelledBy="rate-limit-title" onClose={onCancel} initialFocus={input}>
      <div css={style}>
        <div className="card">
          <h2 id="rate-limit-title">{title}</h2>
          {!!subject && <p className="subject">{subject}</p>}

          <form
            onSubmit={(event) => { event.preventDefault(); apply() }}
          >
            <div className="field">
              <input
                ref={input}
                type="number"
                min="0"
                step="any"
                inputMode="decimal"
                value={unlimited ? '' : text}
                disabled={unlimited}
                aria-label={intl.formatMessage({ id: '{title}, in kilobytes per second', defaultMessage: '{title}, in kilobytes per second' }, { title })}
                onChange={(event) => setText(event.target.value)}
              />
              <span className="unit">{intl.formatMessage({ id: 'kB/s', defaultMessage: 'kB/s' })}</span>
            </div>

            <label className="check">
              <input
                type="checkbox"
                checked={unlimited}
                onChange={(event) => {
                  setUnlimited(event.target.checked)
                  // or unticking would open the dialog's own error
                  if (!event.target.checked && text.trim() === '') setText(limitInputValue(value) || '1000')
                }}
              />
              {intl.formatMessage({ id: 'Unlimited', defaultMessage: 'Unlimited' })}
            </label>

            {!!note && !unlimited && <p className="note">{note}</p>}
            {!!lowWarning && <p className="warning" role="status">{lowWarning}</p>}
            {!!problem && <p className="problem">{problem}</p>}

            <div className="actions">
              <button type="button" onClick={onCancel}>{intl.formatMessage({ id: 'Cancel', defaultMessage: 'Cancel' })}</button>
              <button type="submit" className="primary" disabled={parsed === null}>
                {parsed === UNLIMITED
                  ? intl.formatMessage({ id: 'Remove limit', defaultMessage: 'Remove limit' })
                  // a message of its own, though its English reads the same: a language can join Unlimited and a speed
                  // differently (Korean 무제한으로 but 1.5MB/s로)
                  : parsed === null
                    ? intl.formatMessage({ id: 'Limit to Unlimited', defaultMessage: 'Limit to Unlimited' })
                    : intl.formatMessage({ id: 'Limit to {limit}', defaultMessage: 'Limit to {limit}' }, { limit: formatLimit(parsed, intl) })}
              </button>
            </div>
          </form>
        </div>
      </div>
    </Modal>
  )
}

export default RateLimitDialog
