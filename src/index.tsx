import './stream-guard'
import './torrent/node-shims'

import { css, Global } from '@emotion/react'
import { createRoot } from 'react-dom/client'

import { startClientHost } from './client-api/host'
import Mount from './components/mount'
import { IntlRoot, startLanguage } from './i18n'
import { CLIENT_ROUTE } from './sdk/protocol'
import { PAGE_BG, TEXT } from './theme'
import { isFramed } from './utils/framed'

const style = css`
  /*
   * What colours the scrollbars, the text caret, ::selection and the chrome the UA draws on form
   * controls. Nothing in this repo touches the first three, so for those this one keyword is the
   * whole answer. Form controls are the exception, and only a partial one: the checkboxes and radios
   * in the dialogs set their checked fill with accent-color, while everything else about how the
   * UA paints them still comes from here. Dropping it hands a near-black page a set of white
   * scrollbars and white select popups, and no test would notice.
   */
  :root {
    color-scheme: dark;
  }

  /* a gradient has no logical direction to name */
  :root[dir='rtl'] {
    --inline-start: right;
    --inline-end: left;
  }

  /* :dir() rather than [dir]: the player stays left to right inside a right to left page, and its icons with it.
     Play, the player's controls, the piece map and the speed graph never mirror: time and a file's bytes run left
     to right in every language, as the player's seek bar does. A download's bar does mirror, filling from the start:
     it says how much is done, not where in the file, as in Apple's and Material's guidance and qBittorrent */
  :is(.lucide-arrow-left, .lucide-log-out, .lucide-external-link, .lucide-list, .lucide-arrow-up-narrow-wide, .lucide-arrow-down-wide-narrow):dir(rtl) {
    scale: -1 1;
  }

  /* a name somebody wrote keeps its own order and is cut at its own end, on the side of the row it starts */
  :where([dir='auto']:not(button)) {
    text-align: -webkit-match-parent;
    text-align: match-parent;
  }

  /* spacing pulls Arabic's joined letters apart, and breaks the line Hindi's letters hang from */
  :lang(ar), :lang(hi) {
    letter-spacing: normal !important;
  }

  *, *::before, *::after {
    box-sizing: border-box;
  }

  /*
   * The root gives back whatever the FKN broker reserves at the top of the viewport.
   *
   * Its docked header mode writes an important margin-top on this element plus a matching
   * --fkn-inset-top, and that variable is the app's half of the contract. Without it the margin is
   * added to a root that is already exactly as tall as the viewport, so the document grows by the
   * strip: a second scrollbar appears and the footer sits below the fold at rest.
   *
   * The fallback is 0px, which is every other mode and every page with no broker at all.
   *
   * No backticks in here. This is a css template literal, so one would end it.
   */
  html {
    margin: 0;
    height: calc(100% - var(--fkn-inset-top, 0px));
  }

  /*
   * PAGE_BG is duplicated by hand in app.webmanifest as background_color and theme_color, because a
   * manifest is JSON and cannot import a token, and no build step derives one from the other. They
   * have to move together: the manifest paints the PWA splash and the installed title bar, so a page
   * background changed on its own gives an installed Ripple a splash in the old colour that flips to
   * the new one the instant the document paints, and a title bar that never catches up at all.
   */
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
`

const pathname = window.location.pathname
const headlessClient = isFramed() && pathname === CLIENT_ROUTE
if (isFramed() && (pathname === CLIENT_ROUTE || pathname === '/')) startClientHost()

if (!headlessClient) {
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

  /**
   * The worker makes the app installable, which is what lets the OS route .torrent files and magnet
   * links to it, and it is also the thing every download is written through: `openStreamSink` needs a
   * controller on this page or a save falls back to the picker.
   *
   * `updateViaCache: 'none'` rather than a `_headers` rule, because Cloudflare Pages is known to
   * override cache-control on worker paths, and this option needs nobody's cooperation: the browser
   * skips its own HTTP cache for the script on the first fetch and on every update check.
   */
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {})
    })
  }
}
