import { css } from '@emotion/react'
import { useRef } from 'react'
import { Tooltip, TooltipRefProps } from 'react-tooltip'

import { BORDER_STRONG, ELEVATED_BG, TEXT } from '../theme'

export const HINT_ID = 'ripple-hint'

/**
 * In place of `title`, which waits about a second and is drawn by the browser. Unlike `title` it names nothing for a
 * screen reader: a control with no text needs an `aria-label` of its own.
 */
export const hint = (text: string | null | undefined) =>
  (text ? { 'data-tooltip-id': HINT_ID, 'data-tooltip-content': text } : {})

/**
 * `hint()` for text somebody wrote, set apart (U+2068, U+2069) so it keeps its own order in a chip that takes the page's
 * direction. Not the chip's own direction: a Hebrew sentence opening on `Ripple` would be laid out left to right.
 */
export const typedHint = (text: string | null | undefined) => hint(text && `\u2068${text}\u2069`)

// The colours go through react-tooltip's variables: its stylesheet lands after emotion's at the same specificity, so it
// wins every tie, and a variable set on the element beats its `:root` one. Without `max-width` a long hint is one line,
// pushed sideways until its far end is out of reach.
const style = css`
  --rt-color-dark: ${ELEVATED_BG};
  --rt-color-white: ${TEXT};
  --rt-opacity: 1;

  max-width: min(320px, calc(100vw - 24px));
  white-space: normal;
  overflow-wrap: anywhere;

  padding: 6px 9px !important;
  border: 1px solid ${BORDER_STRONG};
  border-radius: 6px;
  font-size: 0.8rem;
  font-weight: 400;
  line-height: 1.45;
  text-align: start;

  z-index: 1000;
`

/** Mounted once, at the router's root, outside every container that clips. */
export const Hints = () => {
  const tooltip = useRef<TooltipRefProps>(null)
  return (
    <Tooltip
      ref={tooltip}
      id={HINT_ID}
      css={style}
      delayShow={0}
      delayHide={0}
      // against the viewport: an absolute chip lands wrong in a transformed or scrolled container
      positionStrategy="fixed"
      place="top"
      // by selector, so that it also takes the anchors which mount after it
      anchorSelect={`[data-tooltip-id='${HINT_ID}']`}
      // react-tooltip 5 can remove the chip as its fade out ends, or as the timer kept for that fade fires, while a hover
      // asks for it again, and then shows nothing. Asking again after each show lands after any such removal. Fixed
      // upstream in 6.0.12.
      afterShow={() => { if (tooltip.current?.activeAnchor?.matches(':hover, :focus')) tooltip.current.open() }}
    />
  )
}
