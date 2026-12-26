import { css } from '@emotion/react'

import { BORDER_INTERACTIVE, EMPHASIS, SUNKEN_BG, TEXT_MUTED, TEXT_ON_LIGHT } from '../theme'

export const switchTrack = css`
  .track {
    flex: none;
    box-sizing: border-box;
    inline-size: 28px;
    block-size: 16px;
    padding-inline: 2px;
    display: flex;
    align-items: center;
    border: 1px solid ${BORDER_INTERACTIVE};
    border-radius: 8px;
    background: ${SUNKEN_BG};
    @media (prefers-reduced-motion: no-preference) {
      transition: background 120ms ease, border-color 120ms ease;
    }

    &::after {
      content: '';
      inline-size: 10px;
      block-size: 10px;
      border-radius: 50%;
      background: ${TEXT_MUTED};
      @media (prefers-reduced-motion: no-preference) {
        transition: margin 120ms ease, background 120ms ease;
      }
    }
  }

  &[aria-checked='true'] .track {
    border-color: ${EMPHASIS};
    background: ${EMPHASIS};

    &::after {
      margin-inline-start: 12px;
      background: ${TEXT_ON_LIGHT};
    }
  }
`
