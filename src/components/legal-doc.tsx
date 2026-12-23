import type { ReactNode } from 'react'

import { css } from '@emotion/react'
import { Link } from 'react-router-dom'

import { getRoutePath, Route } from '../router/path'
import { HOVER_WASH, PAGE_BG, TEXT, TEXT_FAINT, TEXT_MUTED } from '../theme'

// `min-height` gives back the strip the broker reserved, by which the root is already shorter
const style = css`
  position: relative;
  min-height: calc(100dvh - var(--fkn-inset-top, 0px));
  background: ${PAGE_BG};
  color: ${TEXT_MUTED};
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;

  .shell {
    max-width: 760px;
    margin: 0 auto;
    padding: 24px 24px 72px;
    padding-top: max(24px, var(--fkn-cover-height, 0px));
  }

  .wordmark {
    display: inline-block;
    font-size: 1.5rem;
    font-weight: 900;
    letter-spacing: 0.06em;
    color: ${TEXT};
    text-decoration: none;
    margin-bottom: 40px;
  }

  h1 {
    font-size: 2rem;
    font-weight: 900;
    color: ${TEXT};
    margin: 0 0 6px;
  }

  .updated {
    font-size: 0.85rem;
    color: ${TEXT_FAINT};
    margin-bottom: 32px;
  }

  h2 {
    font-size: 1.15rem;
    font-weight: 800;
    color: ${TEXT};
    margin: 32px 0 10px;
  }

  p, ul {
    font-size: 0.95rem;
    line-height: 1.7;
    margin: 0 0 10px;
  }

  ul {
    padding-inline-start: 22px;
  }

  a {
    color: ${TEXT};
    text-decoration: underline;

    &:hover {
      background: ${HOVER_WASH};
    }
  }
`

/** Kept in English whatever the page's language, so left to right on a right to left page too. */
export const LegalDoc = ({ children }: { children: ReactNode }) => (
  <main css={style} lang="en" dir="ltr">
    <div className="shell">
      <Link className="wordmark" to={getRoutePath(Route.HOME)}>Ripple</Link>
      {children}
    </div>
  </main>
)

export default LegalDoc
