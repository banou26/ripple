import { useId, useRef } from 'react'
import { css } from '@emotion/react'
import { useIntl } from 'react-intl'
import { Tooltip } from 'react-tooltip'

import { BORDER, BORDER_STRONG, CONTROL_BG, CONTROL_HOVER_BG, ELEVATED_BG, FOCUS_RING, TEXT } from '../theme'

// react-tooltip's sheet lands after emotion's and wins every tie (hint.tsx), hence its own variables, the !important and
// the font size on .offer rather than on the chip, whose own is 90%
const style = css`
  --rt-color-dark: ${ELEVATED_BG};
  --rt-color-white: ${TEXT};
  --rt-opacity: 1;

  box-sizing: border-box;
  max-width: min(320px, calc(100vw - 24px));
  border-radius: 6px !important;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: start;
  text-shadow: none;
  z-index: 1000;

  .react-tooltip-content-wrapper { padding: 10px 12px; }

  .offer {
    font-size: 0.8rem;
    font-weight: 400;
    line-height: 1.45;
  }

  p {
    margin: 0;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 8px;
  }

  button {
    font: inherit;
    font-weight: 600;
    padding: 5px 10px;
    border: 1px solid ${BORDER};
    border-radius: 6px;
    background: ${CONTROL_BG};
    color: ${TEXT};
    cursor: pointer;
    transition: background 120ms ease;

    &:hover {
      background: ${CONTROL_HOVER_BG};
    }

    &:focus-visible {
      outline: 2px solid ${FOCUS_RING};
      outline-offset: 2px;
    }
  }
`

// inside the player every size is in its unit, since rem belongs to the page framing it
const playerStyle = css`
  max-width: min(calc(32 * var(--mp-unit)), calc(100vw - calc(2.4 * var(--mp-unit))));
  border-radius: calc(0.6 * var(--mp-unit)) !important;
  z-index: 3;

  .react-tooltip-content-wrapper { padding: calc(0.8 * var(--mp-unit)) calc(1 * var(--mp-unit)); }

  .offer {
    font-size: calc(1.2 * var(--mp-unit));
    line-height: calc(1.7 * var(--mp-unit));
    @media (min-width: 960px) {
      font-size: calc(1.4 * var(--mp-unit));
      line-height: calc(2 * var(--mp-unit));
    }
  }

  .actions {
    gap: calc(0.8 * var(--mp-unit));
    margin-top: calc(0.6 * var(--mp-unit));
  }

  button {
    padding: calc(0.3 * var(--mp-unit)) calc(0.8 * var(--mp-unit));
    border-radius: calc(0.4 * var(--mp-unit));
  }
`

/**
 * Open until answered: `onAnswer(true)` is Turn off VPN. Drawn under the element whose id is `anchor`, with its arrow to
 * the part `pointAt` selects. An answer given with the focus in it hands the focus to that element.
 */
export const QuotaOffer = ({ anchor, pointAt, onAnswer, inPlayer }: {
  anchor: string
  pointAt?: string
  onAnswer: (off: boolean) => void
  inPlayer?: boolean
}) => {
  const intl = useIntl()
  const line = useId()
  const box = useRef<HTMLDivElement>(null)
  const answer = (off: boolean) => {
    // the box goes with the answer, and the focus in it would drop to the start of the page
    if (box.current?.contains(document.activeElement)) document.getElementById(anchor)?.focus()
    onAnswer(off)
  }
  return (
    <Tooltip
      css={[style, inPlayer && playerStyle]}
      anchorSelect={`#${CSS.escape(anchor)}${pointAt ? ` ${pointAt}` : ''}`}
      isOpen
      imperativeModeOnly
      clickable
      role="status"
      // on an edge of the switch, not its centre: floating-ui moves a centred box that runs past the window to the
      // switch's side, where an aligned one is first tried against the other edge
      place={inPlayer ? 'bottom-end' : 'bottom-start'}
      positionStrategy={inPlayer ? 'absolute' : 'fixed'}
      border={`1px solid ${BORDER_STRONG}`}
    >
      <div
        ref={box}
        className="offer"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            answer(false)
          }
          // a button is pressed with Space, which must not also reach the player, which pauses on it
          if (event.key === ' ') event.stopPropagation()
        }}
      >
        <p id={line}>{intl.formatMessage({ id: 'Your daily FKN quota is used up.', defaultMessage: 'Your daily FKN quota is used up.' })}</p>
        <div className="actions">
          <button type="button" aria-describedby={line} onClick={() => answer(true)}>
            {intl.formatMessage({ id: 'Turn off VPN', defaultMessage: 'Turn off VPN' })}
          </button>
          <button type="button" aria-describedby={line} onClick={() => answer(false)}>
            {intl.formatMessage({ id: 'No thanks', defaultMessage: 'No thanks' })}
          </button>
        </div>
      </div>
    </Tooltip>
  )
}
