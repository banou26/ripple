import { ReactNode, useEffect, useRef } from 'react'
import { css } from '@emotion/react'
import { PlacesType, Tooltip, TooltipRefProps } from 'react-tooltip'

import { CONTROL_BG, TEXT } from '../theme'

// react-tooltip's sheet lands after emotion's and wins every tie (hint.tsx), hence its variables and the !important. It
// sets `width: max-content`, and the chip, drawn in place, inherits its row's nowrap, so `max-width` and `white-space`
// are both needed. Sizes are in the player's unit, since rem belongs to the page embedding it.
const style = css`
  --rt-color-dark: ${CONTROL_BG};
  --rt-color-white: ${TEXT};
  --rt-opacity: 1;

  display: flex;
  justify-content: flex-start;

  max-width: min(calc(32 * var(--mp-unit)), calc(100vw - calc(2.4 * var(--mp-unit))));
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: start;

  border-radius: calc(0.6 * var(--mp-unit))!important;
  user-select: none;

  z-index: 3;

  * {
    font-weight: 400;
    font-size: calc(1.2 * var(--mp-unit));
    line-height: calc(1.7 * var(--mp-unit));
    @media (min-width: 960px) {
      font-size: calc(1.4 * var(--mp-unit));
      line-height: calc(2 * var(--mp-unit));
    }
  }

  .react-tooltip-content-wrapper { padding: calc(0.6 * var(--mp-unit)); }
`

const pointer = { x: -1, y: -1, anchors: 0 }
const trackPointer = (event: PointerEvent) => { pointer.x = event.clientX; pointer.y = event.clientY }

const watchPointer = () => {
  if (pointer.anchors++ === 0) {
    window.addEventListener('pointermove', trackPointer, { capture: true, passive: true })
  }
  return () => {
    if (--pointer.anchors === 0) window.removeEventListener('pointermove', trackPointer, { capture: true })
  }
}

interface TooltipDisplayProps {
  id: string
  toolTipText: ReactNode
  text: ReactNode
  tooltipPlace?: PlacesType
  disabled?: boolean
  /**
   * The chip's words as text, for an anchor holding no control. It makes the anchor a Tab stop, since the chip opens on
   * the anchor's own focus, and describes it, since the chip is in the document only while open.
   */
  description?: string
}

export const TooltipDisplay = ({
  id,
  toolTipText,
  text,
  tooltipPlace = 'top',
  disabled = false,
  description
}: TooltipDisplayProps) => {
  const anchor = useRef<HTMLDivElement>(null)
  const tooltip = useRef<TooltipRefProps>(null)

  // Going fullscreen moves the row out from under a pointer that never moved, and the browser fires no mouseout for it,
  // which is all react-tooltip closes on, so the chip would stay. Tested against the anchor's rect (already the new one
  // at fullscreenchange), since a player that fills the window moves nothing and its chip is rightly open.
  useEffect(() => {
    const untrack = watchPointer()
    const closeIfPointerLeft = () => {
      const element = anchor.current
      if (!element) return
      const { left, right, top, bottom } = element.getBoundingClientRect()
      if (pointer.x >= left && pointer.x < right && pointer.y >= top && pointer.y < bottom) return
      tooltip.current?.close()
    }
    const changeEvents: string[] = ['fullscreenchange', 'webkitfullscreenchange']
    for (const type of changeEvents) document.addEventListener(type, closeIfPointerLeft)
    return () => {
      untrack()
      for (const type of changeEvents) document.removeEventListener(type, closeIfPointerLeft)
    }
  }, [])

  return (
    <>
      <div
        ref={anchor}
        data-tooltip-id={id}
        data-open={true}
        data-tooltip-offset={10}
        data-tooltip-place={tooltipPlace}
        tabIndex={description === undefined ? undefined : 0}
        aria-description={description}
      >
        {text}
      </div>
      {
        !disabled && (
          <Tooltip
            ref={tooltip}
            css={style}
            id={id}
            noArrow={true}
            // replaces react-tooltip's own set, whose others are all off for a chip that opens on hover or focus
            globalCloseEvents={{ escape: true }}
          >
            {toolTipText}
          </Tooltip>
        )
      }
    </>
  )
}
