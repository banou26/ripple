import { css } from '@emotion/react'

import { BORDER_STRONG, ELEVATED_BG } from '../theme'
import { MODAL_Z_INDEX } from './modal'

/**
 * For an element put on the body: one raised from a dialog is then the later child, drawn above that dialog's backdrop
 * and outside the page it makes inert. A press goes through it, to the dialog's footer it lies over on a phone.
 */
export const toastStyle = css`
  position: fixed;
  pointer-events: none;
  bottom: 52px;
  left: 50%;
  transform: translateX(-50%);
  background: ${ELEVATED_BG};
  border: 1px solid ${BORDER_STRONG};
  border-radius: 8px;
  padding: 11px 20px;
  font-size: 0.85rem;
  z-index: ${MODAL_Z_INDEX};

  @media (prefers-reduced-motion: no-preference) {
    animation: slide-up 200ms ease-out;
  }

  @keyframes slide-up {
    from {
      opacity: 0;
      transform: translateX(-50%) translateY(14px);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
  }
`
