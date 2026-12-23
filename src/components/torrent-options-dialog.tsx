import type { OptionGroup } from '../torrent/torrent-options'

import { css } from '@emotion/react'
import { useRef } from 'react'
import { useIntl } from 'react-intl'

import {
  BORDER, BORDER_INTERACTIVE, BORDER_STRONG, CONTROL_ACTIVE_BG, CONTROL_BG, CONTROL_HOVER_BG,
  DANGER, EMPHASIS, FOCUS_RING, SUNKEN_BG, SURFACE_BG, TEXT, TEXT_MUTED,
} from '../theme'

import { Modal } from './modal'

// `.switch`: its on and off fills are 1.63:1 apart, under the 3:1 of WCAG 1.4.11, so the knob's travel tells the state
const style = css`
  color: ${TEXT};
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  width: 100%;
  max-width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 64px);

  .card {
    display: flex;
    flex-direction: column;
    max-height: calc(100vh - 64px);
    border-radius: 8px;
    border: 1px solid ${BORDER_STRONG};
    background: ${SURFACE_BG};
  }

  header {
    flex: none;
    display: flex;
    align-items: baseline;
    gap: 12px;
    padding: 16px 18px 12px;
    border-bottom: 1px solid ${BORDER};

    h2 {
      flex: 1;
      min-width: 0;
      margin: 0;
      font-size: 1.05rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }

  .body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 4px 18px 16px;
  }

  .group {
    padding-top: 14px;

    > label {
      display: block;
      padding-bottom: 4px;
      font-size: 0.65rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: ${TEXT_MUTED};
    }
  }

  .opt {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    width: 100%;
    border: none;
    border-radius: 6px;
    background: none;
    color: inherit;
    font: inherit;
    padding: 9px 10px;
    text-align: start;

    &:hover:not(:disabled),
    &:focus-visible {
      background: ${CONTROL_HOVER_BG};
      outline: none;
    }

    &:focus-visible {
      box-shadow: inset 0 0 0 2px ${FOCUS_RING};
    }

    &:disabled {
      opacity: 0.45;
      cursor: default;
    }

    &.danger:not(:disabled) .label {
      color: ${DANGER};
    }

    .text {
      flex: 1;
      min-width: 0;
    }

    .label {
      display: block;
      font-size: 0.88rem;
    }

    .hint {
      display: block;
      margin-top: 2px;
      color: ${TEXT_MUTED};
      font-size: 0.78rem;
      line-height: 1.35;
    }
  }

  .switch {
    flex: none;
    margin-top: 2px;
    width: 32px;
    height: 18px;
    border-radius: 999px;
    border: 1px solid ${BORDER_INTERACTIVE};
    background: ${SUNKEN_BG};
    position: relative;
    transition: background 120ms ease;

    &::after {
      content: '';
      position: absolute;
      top: 1px;
      inset-inline-start: 1px;
      width: 14px;
      height: 14px;
      border-radius: 999px;
      background: ${EMPHASIS};
      transition: inset-inline-start 120ms ease;
    }

    &[data-on] {
      background: ${CONTROL_ACTIVE_BG};

      &::after {
        inset-inline-start: 15px;
      }
    }
  }

  .dot {
    flex: none;
    position: relative;
    margin-top: 3px;
    width: 15px;
    height: 15px;
    border-radius: 999px;
    border: 2px solid ${BORDER_INTERACTIVE};

    &[data-on] {
      border-color: ${EMPHASIS};
    }

    &[data-on]::after {
      content: '';
      position: absolute;
      inset: 0;
      margin: auto;
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: ${EMPHASIS};
    }
  }

  .spacer {
    flex: none;
    width: 32px;
  }

  footer {
    flex: none;
    display: flex;
    justify-content: flex-end;
    padding: 12px 18px;
    border-top: 1px solid ${BORDER};

    button {
      border: 1px solid ${BORDER};
      border-radius: 6px;
      background: ${CONTROL_BG};
      color: ${TEXT};
      padding: 6px 18px;
      font: inherit;
      font-size: 0.85rem;
      font-weight: 700;

      &:hover {
        background: ${CONTROL_HOVER_BG};
        border-color: ${BORDER_STRONG};
      }
    }
  }
`

export const TorrentOptionsDialog = ({
  title, groups, onClose,
}: {
  title: string
  groups: OptionGroup[]
  onClose: () => void
}) => {
  const intl = useIntl()
  const closeRef = useRef<HTMLButtonElement>(null)

  return (
    <Modal labelledBy="torrent-options-title" onClose={onClose} initialFocus={closeRef}>
      <div css={style}>
      <div className="card">
        <header>
          <h2 id="torrent-options-title">{title}</h2>
        </header>
        <div className="body">
          {groups.map((group) => (
            <div className="group" key={group.id} role="group" aria-label={group.label}>
              <label dir={group.typed ? 'auto' : undefined}>{group.label}</label>
              {group.items.map((item) => {
                // `key` is not in here: React warns about one that arrives by spread
                const common = {
                  type: 'button' as const,
                  className: 'opt' + (item.kind === 'action' && item.danger ? ' danger' : ''),
                  disabled: !!item.disabled,
                }
                const hint = item.disabled ?? item.hint
                if (item.kind === 'toggle') {
                  return (
                    <button
                      key={item.id}
                    {...common}
                      role="switch"
                      aria-checked={item.checked}
                      onClick={() => item.apply(!item.checked)}
                    >
                      <span className="switch" data-on={item.checked || undefined} aria-hidden="true"/>
                      <span className="text">
                        <span className="label" dir={item.typed ? 'auto' : undefined}>{item.label}</span>
                        {hint && <span className="hint">{hint}</span>}
                      </span>
                    </button>
                  )
                }
                if (item.kind === 'radio') {
                  return (
                    <button
                      key={item.id}
                    {...common}
                      role="radio"
                      aria-checked={item.selected}
                      onClick={item.apply}
                    >
                      <span className="dot" data-on={item.selected || undefined} aria-hidden="true"/>
                      <span className="text">
                        <span className="label">{item.label}</span>
                        {hint && <span className="hint">{hint}</span>}
                      </span>
                    </button>
                  )
                }
                return (
                  <button
                    key={item.id}
                    {...common}
                    onClick={() => { item.run(); onClose() }}
                  >
                    <span className="spacer" aria-hidden="true"/>
                    <span className="text">
                      <span className="label" dir={item.typed ? 'auto' : undefined}>{item.label}</span>
                      {hint && <span className="hint">{hint}</span>}
                    </span>
                  </button>
                )
              })}
            </div>
          ))}
        </div>
        <footer>
          {/* Done, with no Cancel: each choice has already applied */}
          <button type="button" ref={closeRef} onClick={onClose}>{intl.formatMessage({ id: 'Done#button', defaultMessage: 'Done', description: 'button' })}</button>
        </footer>
      </div>
      </div>
    </Modal>
  )
}
