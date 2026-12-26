import type { TorrentState } from '../torrent/types'

import { css, keyframes } from '@emotion/react'

import {
  CONTROL_BG, STATE_DOWN, STATE_ERROR, STATE_MISSING, STATE_MISSING_EDGE, STATE_PAUSED, STATE_QUEUED, STATE_UP,
  TEXT_MUTED, tint,
} from '../theme'

export const STATE_HUE: Record<TorrentState, string> = {
  downloading: STATE_DOWN,
  checking: STATE_DOWN,
  seeding: STATE_UP,
  completed: STATE_UP,
  paused: STATE_PAUSED,
  queued: STATE_QUEUED,
  waiting: STATE_PAUSED,
  starting: STATE_MISSING,
  error: STATE_ERROR,
  retrying: STATE_ERROR,
  missing: STATE_MISSING,
}

/**
 * Sets `--hue`, `--tint` and `--edge` on anything carrying `data-state`. Files missing and Starting keep the neutral chip
 * fill, since grey on a grey tint would fall under AA.
 */
export const stateHues = css`
  ${Object.entries(STATE_HUE).map(([state, hue]) => `
    [data-state='${state}'] {
      --hue: ${hue};
      --tint: ${hue === STATE_MISSING ? CONTROL_BG : tint(hue)};
      --edge: ${hue === STATE_MISSING ? STATE_MISSING_EDGE : hue};
    }
  `).join('')}
`

// `keyframes` rather than a raw `@keyframes pulse`, whose bare name animates only while a stylesheet declaring it is mounted
const pulse = keyframes`
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
`

export const badgeRules = css`
  .badge {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.65rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    padding: 3px 10px;
    border-radius: 4px;
    background: var(--tint, ${CONTROL_BG});
    border: 1px solid var(--tint, ${CONTROL_BG});
    color: var(--hue, ${TEXT_MUTED});

    &::before {
      content: '';
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: currentColor;
    }

    @media (prefers-reduced-motion: no-preference) {
      &.downloading, &.checking, &.starting, &.retrying {
        &::before {
          animation: ${pulse} 1.6s ease-in-out infinite;
        }
      }
    }
  }
`
