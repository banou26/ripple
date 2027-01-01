import './stream-guard'
import './torrent/node-shims'

import { css, Global } from '@emotion/react'
import { createRoot } from 'react-dom/client'

import { startClientHost } from './client-api/host'
import Mount from './components/mount'
import { IntlRoot, startLanguage } from './i18n'
import { Background } from './router/background'
import { preparePlayerWidget } from './router/prepare-player'
import { backgroundPage } from './torrent/background'
import { CLIENT_ROUTE } from './sdk/protocol'
import { PAGE_BG, TEXT } from './theme'
import { isFramed } from './utils/framed'

// A high contrast theme paints every background alike, which is all that tells these from the ones beside them.
const CHOSEN = ":is([data-on], [aria-pressed='true'], [role='switch'][aria-checked='true'] .track, .row-check input:checked)"

// `color-scheme`: the scrollbars, the caret, ::selection and select popups take their dark colours from it alone.
// `--inline-start`: a gradient has no logical direction to name.
// `:dir()` and not `[dir]`: the player stays left to right inside a right to left page, and its icons with it. Play, the
// piece map and the speed graph never mirror, since time and a file's bytes run left to right in every language.
// `match-parent`: a name somebody wrote keeps its own order, on the side its row starts.
// `letter-spacing`: spacing pulls Arabic's joined letters apart and breaks the line Hindi's letters hang from.
// `html` gives back the strip the FKN broker's docked header reserves with a margin, or the page would scroll by it.
// PAGE_BG is also written by hand in app.webmanifest, as background_color and theme_color: change them together.
const style = css`
  :root {
    color-scheme: dark;
  }

  :root[dir='rtl'] {
    --inline-start: right;
    --inline-end: left;
  }

  :is(.lucide-arrow-left, .lucide-log-out, .lucide-external-link, .lucide-list, .lucide-arrow-up-narrow-wide, .lucide-arrow-down-wide-narrow):dir(rtl) {
    scale: -1 1;
  }

  :where([dir='auto']:not(button)) {
    text-align: -webkit-match-parent;
    text-align: match-parent;
  }

  :lang(ar), :lang(hi) {
    letter-spacing: normal !important;
  }

  *, *::before, *::after {
    box-sizing: border-box;
  }

  html {
    margin: 0;
    height: calc(100% - var(--fkn-inset-top, 0px));
  }

  body {
    margin: 0;
    height: 100%;
    background: ${PAGE_BG};
    color: ${TEXT};
    font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  }

  body > .mount {
    height: 100%;
  }

  @media (forced-colors: active) {
    ${CHOSEN} {
      forced-color-adjust: none;
      background: SelectedItem !important;
    }

    ${CHOSEN}, ${CHOSEN} *, ${CHOSEN} + svg {
      color: SelectedItemText !important;
    }
  }
`

const pathname = window.location.pathname
const headlessClient = isFramed() && pathname === CLIENT_ROUTE
if (isFramed() && (pathname === CLIENT_ROUTE || pathname === '/')) startClientHost()

if (backgroundPage(window.location)) {
  createRoot(document.createDocumentFragment()).render(<IntlRoot><Background/></IntlRoot>)
} else if (!headlessClient) {
  const rootElem = document.body.appendChild(document.createElement('div'))
  rootElem.classList.add('mount')
  const root = createRoot(rootElem)

  // no top-level await: the service worker's load listener below must be added before a catalogue arrives
  void startLanguage().then(() => root.render(
    <IntlRoot>
      <Global styles={style}/>
      <Mount/>
    </IntlRoot>
  ))

  void preparePlayerWidget()
  window.addEventListener('online', () => { void preparePlayerWidget() })

  // Every download is written through the worker: `openStreamSink` needs a controller on this page. `updateViaCache`
  // rather than a `_headers` rule, since Cloudflare Pages can override cache-control on worker paths.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {})
    })
  }
}
