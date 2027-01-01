import { css } from '@emotion/react'
import {
  BORDER, BORDER_INTERACTIVE, BORDER_STRONG,
  CHART_PRIMARY, CHART_PRIMARY_FILL, CHART_SECONDARY,
  CONTROL_ACTIVE_BG, CONTROL_BG, CONTROL_HOVER_BG,
  ELEVATED_BG, EMPHASIS, FOCUS_RING, GROUP_BAND, GROUP_COUNT_BG, GROUP_TEXT, HOVER_WASH, OK,
  PAGE_BG, STATE_DOWN, STATE_UP, SUNKEN_BG, SURFACE_BG,
  TEXT, TEXT_MUTED, WARN,
} from '../theme'
import { badgeRules, stateHues } from './badge-style'
import { pickedRowStyle } from '../components/bulk-actions'

const PHONE_MAX = 700
// with its badge and buttons beside it, a row's text had 130px at 768, an iPad's width: a name took five lines
const ROW_STACKS_MAX = 1000
// The readouts come in over a visit's first second, so whether they take one line or two is the window's to say and never
// theirs, or the list and the VPN's switch would move then. In 18 of 27 languages they need more than 1280px beside a graph
// of 120px, and 1275px at most but in Greek and Hungarian (1375px) beside one of 40px.
const READOUTS_STACK_MAX = 1279
const WORDMARK_MIN = 800
// the add field's floor wherever it is open: a phone's row that leaves it less folds it to its glyph until it is used
export const FIELD_FLOOR = 240
export const CREATE_WORDS_MIN = 960

// Every rule is scoped to this element, so a row outside it has no styles.
//
// [data-room]: the texts a live figure can show, one per line, so it keeps the room of the widest in any font, and a line's
// height while it is empty. A fixed width does not: 5.4em holds 999.9 MB/s in Noto Sans Bold (5.35em), not in DejaVu Sans Bold
// (6.23em). Its ::after needs min-width, since overflow makes it a scroll container, whose automatic minimum in a grid is 0.
// .logo img filter: the file's own blues are 1.8:1 on the bar.
// .file-button input: sized to nothing, since display: none would take the file picker out of the tab order.
// .fades: drawn over the line, since a mask also cut away the quota offer the VPN switch raises under it.
// .line padding: or the scroll cuts the VPN switch's overhanging target and the focus rings.
// .vpn strong::after: no room kept for its widest word, which would be a gap before the next readout, 73px in English.
// .inbound button, .meta line-height: normal makes room for a fallback font, 0.7px for Devanagari (WebKit on macOS 15) and 4px
// for Thai, so a line whose words give way to figures would move the buttons under it.
// svg.graph: a class, never a bare svg, which has the specificity of the VPN readout's own glyph rule: the later one inserted
// wins, and Emotion inserts in the order pages are visited.
// main margin-top: a scroller's padding scrolls away with its content.
// main min-height: a card, or the column names and two rows, when the details take the rest of a short window.
// .bar .fill: no width transition. The width moves on every engine tick, so one never ends (23 against 9 ms/s of main thread).
// footer .on:hover: the outline, since CONTROL_HOVER_BG is darker than CONTROL_ACTIVE_BG and would dim an active toggle.
// .bulk-bar: sticky for a phone, where the page scrolls and the list ends below the window.
// Phone, order: the handle of FKN's folded bar lies over the middle of the row, and Chromium gives it every touch within 10px
// of what is drawn. So the add field ends before it, and the account's button, 140px wide, has its middle after it.
// Phone, iframe: fkn.app's pill cannot narrow, since its words wrap, so it is scaled down under 360px.
// Phone, data-folded: the controls the open field covers stay in the row, hidden, so its measured room holds, and in the tab
// order. A field typed in the other direction than the page's has the glyph at its end.
// Phone, main: room for a row, unless the details are open (a later sibling, maybe after the bulk bar): they would open
// below the fold.
export const style = css`
  height: calc(100dvh - var(--fkn-inset-top, 0px));
  display: flex;
  flex-direction: column;
  background: ${PAGE_BG};
  color: ${TEXT};
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;

  ${stateHues}

  a {
    text-decoration: none;
  }

  [data-room] {
    display: inline-grid;
    min-height: 1lh;

    &::after {
      content: attr(data-room);
      height: 0;
      overflow: hidden;
      visibility: hidden;
      white-space: pre;
      min-width: max-content;
    }
  }

  button {
    font-family: inherit;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease, transform 120ms ease, box-shadow 120ms ease;

    &:active {
      transform: scale(0.98);
    }
  }

  header {
    flex: none;
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 18px;
    background: ${SURFACE_BG};
    border-bottom: 1px solid ${BORDER};

    .logo {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      text-decoration: none;
      transition: opacity 120ms ease;

      .wordmark {
        display: none;
        font-size: 1.2rem;
        font-weight: 900;
        letter-spacing: 0.06em;
        color: ${TEXT};
        white-space: nowrap;
      }

      img {
        height: 30px;
        width: auto;
        flex: none;
        filter: invert(1) hue-rotate(180deg);
      }

      &:hover { opacity: 0.75; }

      &:focus-visible {
        outline: none;
        border-radius: 4px;
        box-shadow: 0 0 0 2px ${FOCUS_RING};
      }
    }

    @media (width >= ${WORDMARK_MIN}px) {
      .logo {
        img {
          height: 26px;
        }

        .wordmark {
          display: inline;
        }
      }
    }

    form {
      flex: 1;
      display: flex;
      min-width: ${FIELD_FLOOR}px;
    }

    .field {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 2px;
      padding-block: 3px;
      padding-inline: 18px 5px;
      border-radius: 999px;
      background: ${SUNKEN_BG};
      border: 1px solid ${BORDER_INTERACTIVE};
      transition: border-color 120ms ease, box-shadow 120ms ease, background 120ms ease;

      /* the buttons in here have rings of their own */
      &:has(input:not([type='file']):focus) {
        border-color: ${FOCUS_RING};
        box-shadow: 0 0 0 3px ${FOCUS_RING};
      }

      &[data-drop] {
        border-color: ${EMPHASIS};
        border-style: dashed;
        background: ${HOVER_WASH};
        box-shadow: 0 0 0 3px ${EMPHASIS};
      }

      .glyph {
        display: none;
      }

      input:not([type='file']) {
        flex: 1;
        min-width: 0;
        background: none;
        border: none;
        outline: none;
        padding: 9px 0;
        color: ${TEXT};
        font-family: inherit;
        font-size: 0.9rem;
        text-overflow: ellipsis;

        &::placeholder { color: ${TEXT_MUTED}; }
      }

      .sep {
        flex: none;
        width: 1px;
        height: 20px;
        margin: 0 5px;
        background: ${BORDER_STRONG};
      }
    }

    .icon {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      padding: 0;
      border: none;
      border-radius: 50%;
      background: none;
      color: ${TEXT_MUTED};
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease;

      svg { width: 17px; height: 17px; }

      &:hover:not(:disabled):not([aria-disabled='true']) {
        background: ${HOVER_WASH};
        color: ${TEXT};
      }

      &:focus-visible,
      &:has(:focus-visible) {
        outline: none;
        box-shadow: 0 0 0 2px ${FOCUS_RING};
      }

      &:disabled,
      &[aria-disabled='true'] {
        opacity: 0.35;
        cursor: default;
      }

      &.go:not(:disabled) { color: ${TEXT}; }

      &.file-button {
        position: relative;
        overflow: hidden;

        input[type='file'] {
          position: absolute;
          inset-block-start: 0;
          inset-inline-start: 0;
          width: 1px;
          height: 1px;
          opacity: 0;
          pointer-events: none;
        }
      }
    }

    .tool {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 38px;
      height: 38px;
      padding: 0;
      border-radius: 6px;
      border: 1px solid ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT};

      svg { width: 17px; height: 17px; }

      &:hover {
        background: ${CONTROL_HOVER_BG};
        border-color: ${BORDER_STRONG};
      }

      &:focus-visible {
        outline: none;
        box-shadow: 0 0 0 2px ${FOCUS_RING};
      }
    }

    .tool.create span {
      display: none;
    }

    &[data-plugins-wrapped] {
      padding-bottom: calc(12px + 38px + 12px);

      > .plugins {
        position: absolute;
        bottom: 12px;
        inset-inline-end: 18px;
      }
    }

    @media (width >= ${CREATE_WORDS_MIN}px) {
      .tool.create {
        width: auto;
        gap: 7px;
        padding: 0 14px;
        font: inherit;
        font-size: 0.85rem;
        font-weight: 700;

        span { display: inline; }
      }
    }
  }

  .surface {
    background: ${SURFACE_BG};
    border: 1px solid ${BORDER};
  }

  .storage-warning {
    flex: none;
    margin: 14px 16px 0;
    padding: 14px 18px;
    border-radius: 8px;
    border: 1px solid ${WARN};
    display: flex;
    flex-direction: column;
    gap: 4px;
    overflow-wrap: anywhere;

    strong { color: ${WARN}; font-size: 0.95rem; }
    span { color: ${TEXT_MUTED}; font-size: 0.85rem; line-height: 1.6; }

    button {
      align-self: flex-start;
      margin-top: 6px;
      border-radius: 6px;
      padding: 6px 16px;
      font-size: 0.8rem;
      font-weight: 700;
      text-align: start;
      border: 1px solid ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT};

      &:hover {
        background: ${CONTROL_HOVER_BG};
        border-color: ${BORDER_STRONG};
      }
    }

    .source {
      display: flex;
      gap: 8px;

      button:last-child { flex: none; }
    }

    .answers {
      display: flex;
      flex-wrap: wrap;
      column-gap: 8px;
    }

    &.offline, &.question {
      border-color: ${BORDER_STRONG};

      strong { color: ${TEXT}; }
    }
  }

  .stats {
    flex: none;
    display: flex;
    align-items: stretch;
    gap: 24px;
    margin: 14px 16px 0;
    padding: 14px 18px;
    border-radius: 8px;

    .readouts {
      flex: 0 1 auto;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 14px 26px;

      > :first-child { flex: none; }
    }

    .fades {
      position: relative;
      min-width: 0;
      margin: -4px -8px;

      &::before, &::after {
        content: '';
        position: absolute;
        top: 0;
        bottom: 0;
        width: 28px;
        pointer-events: none;
        visibility: hidden;
      }

      &::before { inset-inline-start: 0; background: linear-gradient(to var(--inline-end, right), ${SURFACE_BG}, transparent); }
      &::after { inset-inline-end: 0; background: linear-gradient(to var(--inline-start, left), ${SURFACE_BG}, transparent); }
      &[data-more-start]::before, &[data-more-end]::after { visibility: visible; }
    }

    .line {
      display: flex;
      align-items: center;
      gap: 26px;
      padding: 4px 8px;
      overflow-x: auto;
      scrollbar-width: none;

      &::-webkit-scrollbar { display: none; }

      > * { flex: none; }
    }

    .vpn strong::after {
      content: none;
    }

    .stat {
      display: flex;
      flex-direction: column;
      gap: 2px;

      label {
        font-size: 0.65rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: ${TEXT_MUTED};
      }

      strong {
        font-size: 1.05rem;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }

      &.storage.low strong {
        color: ${WARN};
      }

      &.big strong {
        font-size: 1.7rem;
        line-height: 1.1;
        color: ${TEXT};
      }

      &.down.live strong { color: ${STATE_DOWN}; }
      &.up.live strong { color: ${STATE_UP}; }

      &.quota strong.ok {
        color: ${OK};
      }

      &.quota.throttled strong {
        color: ${WARN};
      }

      &.quota a, &.inbound button {
        font-size: 0.62rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: ${TEXT_MUTED};
        text-decoration: underline;

        /* its own line is 12px high, too low for a finger: all of the cell answers */
        &::before {
          content: '';
          position: absolute;
          inset: 0;
        }
      }

      &.quota, &.inbound { position: relative; }

      /* beside the label, since a third line would move the list as the quota comes in */
      &.quota.throttled {
        display: grid;
        grid-template-columns: auto 1fr;
        column-gap: 10px;

        strong { grid-row: 2; grid-column: 1 / -1; }
        a { align-self: center; line-height: 1; white-space: nowrap; }
      }

      &.quota a:hover, &.inbound button:hover {
        color: ${TEXT};
      }

      &.inbound button {
        padding: 0;
        border: none;
        background: none;
        font-family: inherit;
        line-height: 1.2;
        cursor: pointer;

        &:focus-visible { outline: 2px solid ${FOCUS_RING}; outline-offset: 2px; }
      }

      &.sync strong.ok {
        color: ${OK};
      }

      &.sync.error strong {
        color: ${WARN};
      }
    }

    svg.graph {
      flex: 1;
      min-width: 40px;
      height: 52px;
      align-self: center;

      polyline {
        fill: none;
        stroke: ${CHART_PRIMARY};
        stroke-width: 1.2;
        vector-effect: non-scaling-stroke;
      }
    }
  }

  main {
    flex: 1;
    overflow-x: hidden;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 14px;
    padding: 0 16px 14px;
    min-height: 8rem;

    &:has(> .torrent-table) {
      scroll-padding-top: 38px;
    }
  }

  .group-head {
    flex: none;
    margin: 4px 0 0;
    padding: 0;
    border-radius: 6px;
    background: ${GROUP_BAND};
    color: ${GROUP_TEXT};
    font-size: 1.05rem;
    font-weight: 600;
    letter-spacing: 0.01em;

    button {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 6px 10px;
      border: none;
      border-radius: inherit;
      background: none;
      color: inherit;
      font: inherit;
      letter-spacing: inherit;
      text-align: start;
      cursor: pointer;
      transition: background 120ms ease;

      &:hover { background: ${HOVER_WASH}; }

      &:focus-visible { outline: none; box-shadow: inset 0 0 0 2px ${FOCUS_RING}; }

      &[aria-expanded='false'] .chev { transform: rotate(-90deg); }

      &[aria-expanded='false']:dir(rtl) .chev { transform: rotate(90deg); }
    }

    .chev {
      flex: none;
      color: ${TEXT_MUTED};
      transition: transform 120ms ease;
    }

    .count {
      flex: none;
      padding: 1px 9px;
      border-radius: 999px;
      background: ${GROUP_COUNT_BG};
      font-size: 0.75rem;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
    }
  }

  .torrent[data-dragging='true'], .group-row[data-dragging='true'] { opacity: 0.55; }
  .torrent[tabindex]:focus-visible, .group-row[tabindex]:focus-visible { outline: 2px solid ${FOCUS_RING}; outline-offset: -2px; }
  .torrent[data-drop='before'], .group-row[data-drop='before'] { box-shadow: 0 -2px 0 0 ${FOCUS_RING}; }
  .torrent[data-drop='after'], .group-row[data-drop='after'] { box-shadow: 0 2px 0 0 ${FOCUS_RING}; }
  .torrent[data-drop='into'], .group-row[data-drop='into'] { border-color: ${FOCUS_RING}; box-shadow: 0 0 0 2px ${FOCUS_RING}; }

  .torrent.group-row {
    cursor: pointer;

    .poster.group-poster {
      background: none;
      border: none;
      border-radius: 0;
    }

    &:not([data-expanded='true']):not([data-drop='after']):not([data-drop='into'])::after {
      content: '';
      position: absolute;
      inset-inline: 10px;
      bottom: -5px;
      height: 4px;
      border-end-start-radius: 6px;
      border-end-end-radius: 6px;
      background: ${SURFACE_BG};
      border: 1px solid ${BORDER_STRONG};
      border-top: none;
      pointer-events: none;
    }

    .title {
      align-items: center;
      gap: 8px;
    }

    .expand-btn {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      padding: 0;
      border: 1px solid ${BORDER};
      border-radius: 5px;
      background: ${CONTROL_BG};
      color: ${TEXT_MUTED};
      cursor: pointer;
      align-self: center;

      &:hover { color: ${TEXT}; background: ${CONTROL_HOVER_BG}; border-color: ${BORDER_STRONG}; }
      &:focus-visible { outline: 2px solid ${FOCUS_RING}; outline-offset: 1px; }

      svg { flex: none; transition: transform 120ms ease; }
    }

    &:not([data-expanded='true']):dir(rtl) .expand-btn svg {
      transform: rotate(180deg);
    }

    &[data-expanded='true'] .expand-btn svg {
      transform: rotate(90deg);
    }

    .group-count {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      background: ${GROUP_COUNT_BG};
      color: ${GROUP_TEXT};
      font-size: 0.75rem;
      font-weight: 700;
      line-height: 1.2;
      font-variant-numeric: tabular-nums;

      svg { flex: none; }
    }
  }

  .group-children {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-inline-start: 20px;
    padding-inline-start: 12px;
    border-inline-start: 2px solid ${BORDER_STRONG};
  }

  .group-empty {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px dashed ${BORDER};
    color: ${TEXT_MUTED};
    font-size: 0.82rem;
  }

  .torrent, .sample {
    &.selected {
      border-color: ${BORDER_INTERACTIVE};
      background: ${CONTROL_BG};
    }

    &.picked { ${pickedRowStyle} }

    cursor: default;

    flex: none;
    position: relative;
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    align-items: stretch;
    gap: 12px;
    transition: border-color 120ms ease, background 120ms ease;

    &::before {
      content: '';
      position: absolute;
      inset-inline-start: -1px;
      top: 12px;
      bottom: 12px;
      width: 4px;
      border-start-end-radius: 4px;
      border-end-end-radius: 4px;
      background: var(--edge, transparent);
    }

    &.picked::before { content: none; }

    &:hover {
      border-color: ${BORDER_STRONG};
    }

    .content {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: 8px;
    }

    .main {
      display: flex;
      align-items: center;
      gap: 12px;
      min-height: 62px;
    }

    .poster {
      flex: none;
      align-self: stretch;
      box-sizing: border-box;
      width: 150px;
      min-height: 84px;
      max-height: 148px;
      border-radius: 8px;
      object-fit: cover;
      background: ${SUNKEN_BG};
      border: 1px solid ${BORDER};
    }

    img.poster { contain: size; }

    > .row-check {
      position: absolute;
      top: 7px;
      inset-inline-start: 9px;
      z-index: 1;
    }

    .poster.placeholder {
      display: grid;
      place-items: center;
      align-content: center;
      gap: 4px;
      border-color: ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT_MUTED};

      svg { width: 20px; height: 20px; }
      .ext { font-size: 11px; font-weight: 600; line-height: 1; letter-spacing: 0.04em; }
    }

    .body {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: 6px;
    }

    .title {
      display: flex;
      align-items: baseline;
      gap: 10px;

      strong {
        flex: 1;
        font-size: 0.95rem;
        font-weight: 600;
        overflow-wrap: anywhere;
      }

      .pct {
        flex: none;
        font-size: 0.85rem;
        font-variant-numeric: tabular-nums;
        color: ${TEXT_MUTED};
      }
    }

    .side .pct {
      color: var(--hue, ${TEXT});
      font-weight: 600;
    }

    ${badgeRules}

    .retry {
      color: ${TEXT};
      overflow-wrap: anywhere;
    }

    .unavailable {
      color: ${WARN};
      overflow-wrap: anywhere;
    }

    .bar {
      height: 4px;
      border-radius: 2px;
      background: var(--tint, ${SUNKEN_BG});
      overflow: hidden;

      .fill {
        height: 100%;
        border-radius: 2px;
        background: var(--hue, ${EMPHASIS});
      }
    }

    .meta {
      flex: 1;
      display: flex;
      flex-wrap: wrap;
      gap: 3px 14px;
      color: ${TEXT_MUTED};
      font-size: 0.8rem;
      line-height: 1.35;
      font-variant-numeric: tabular-nums;

      .rate.down.live { color: ${STATE_DOWN}; }
      .rate.up.live { color: ${STATE_UP}; }

      .temp {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 0 6px;
        border-radius: 4px;
        border: 1px solid ${BORDER};
        background: ${CONTROL_BG};
        color: ${TEXT_MUTED};
        font: inherit;
        font-size: inherit;
        cursor: pointer;

        svg { width: 11px; height: 11px; }

        &:hover { color: ${TEXT}; border-color: ${BORDER_STRONG}; }
      }

      .limit {
        padding: 0 6px;
        border-radius: 4px;
        color: ${TEXT_MUTED};
        background: ${CONTROL_BG};
        border: 1px solid ${BORDER};

        &.low {
          color: ${WARN};
          border-color: ${WARN};
        }
      }
    }

    .spark {
      flex: none;
      width: 84px;
      height: 26px;
      align-self: center;

      .down-fill { fill: ${CHART_PRIMARY_FILL}; }

      .down-line {
        fill: none;
        stroke: ${CHART_PRIMARY};
        stroke-width: 1.2;
        vector-effect: non-scaling-stroke;
      }

      .up-line {
        fill: none;
        stroke: ${CHART_SECONDARY};
        stroke-width: 1;
        vector-effect: non-scaling-stroke;
      }
    }

    .side {
      flex: none;
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .actions {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 6px;

      a, button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 32px;
        height: 32px;
        padding: 0;
      }

      svg {
        display: block;
      }

      .saving {
        font-size: 0.68rem;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
      }

      a, button {
        border-radius: 4px;
        font-size: 0.8rem;
        font-weight: 700;
      }

      .primary,
      button {
        border: 1px solid ${BORDER};
        background: ${CONTROL_BG};
        color: ${TEXT};

        &:hover {
          background: ${CONTROL_HOVER_BG};
          border-color: ${BORDER_STRONG};
        }

        &:disabled {
          opacity: 0.6;
          cursor: default;
        }
      }
    }
  }

  .sample .actions button {
    width: auto;
    padding: 0 12px;
  }

  .setup-check {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px 12px;
    padding: 10px 14px;
    border-radius: 8px;

    .title {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: ${TEXT};
      font-size: 0.9rem;

      svg {
        flex: none;
        width: 16px;
        height: 16px;
        color: ${TEXT_MUTED};
      }
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;

      button {
        height: 32px;
        padding: 0 12px;
        border-radius: 6px;
        font-size: 0.82rem;
        font-weight: 600;
        border: 1px solid ${BORDER};
        background: ${CONTROL_BG};
        color: ${TEXT};

        &:hover {
          background: ${CONTROL_HOVER_BG};
          border-color: ${BORDER_STRONG};
        }
      }
    }
  }

  .link {
    border: none;
    background: none;
    padding: 0;
    margin-inline-start: 8px;
    font: inherit;
    font-size: inherit;
    color: ${TEXT};
    text-decoration: underline;
    cursor: pointer;
  }

  .bulk-bar {
    position: sticky;
    bottom: 8px;
    z-index: 2;
    margin: 0 16px 8px;
  }

  .hidden-note {
    flex: none;
    margin-top: 4px;
    padding: 8px 2px;
    color: ${TEXT_MUTED};
    font-size: 0.8rem;
  }

  .empty {
    position: relative;
    margin: auto;
    text-align: center;
    color: ${TEXT_MUTED};
    font-size: 0.95rem;
    line-height: 1.7;
    padding: 24px;

    h1 {
      margin: 0 0 12px;
      font-size: clamp(1.7rem, 4.5vw, 2.6rem);
      font-weight: 900;
      letter-spacing: -0.01em;
      line-height: 1.15;
      color: ${TEXT};

      em {
        font-style: normal;
      }
    }

    .hints {
      display: flex;
      justify-content: center;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 22px;

      span {
        padding: 6px 14px;
        border-radius: 4px;
        border: 1px solid ${BORDER};
        background: ${SURFACE_BG};
        font-size: 0.78rem;
        color: ${TEXT_MUTED};
      }
    }
  }

  .drop {
    position: fixed;
    inset: 12px;
    z-index: 20;
    display: grid;
    place-items: center;
    border: 2px dashed ${EMPHASIS};
    border-radius: 8px;
    pointer-events: none;
    opacity: 0;
    transition: opacity 150ms ease;

    span {
      padding: 10px 22px;
      border-radius: 8px;
      background: ${ELEVATED_BG};
      border: 1px solid ${BORDER_STRONG};
      color: ${TEXT};
      font-size: 1rem;
      font-weight: 800;
      letter-spacing: 0.02em;
    }
  }

  &[data-drag] .drop {
    opacity: 1;
  }

  footer {
    flex: none;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 18px;
    padding: 8px 16px;
    background: ${SURFACE_BG};
    border-top: 1px solid ${BORDER};
    font-size: 0.78rem;
    color: ${TEXT_MUTED};

    a {
      color: ${TEXT_MUTED};
      transition: color 120ms ease;

      &:hover {
        color: ${TEXT};
      }
    }

    .source {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    .community, .github {
      display: grid;
      place-items: center;
      width: 24px;
      height: 24px;
      border-radius: 4px;

      &:focus-visible { outline: 2px solid ${FOCUS_RING}; }
    }

    .build {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.01em;
      opacity: 0.85;
    }

    .controls {
      margin-inline-start: auto;
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 18px;
    }

    .folder {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 7px;

      button {
        font-size: 0.75rem;
        padding: 4px 12px;
        border-radius: 4px;
        border: 1px solid ${BORDER};
        background: ${CONTROL_BG};
        color: ${TEXT_MUTED};

        &:hover {
          background: ${CONTROL_HOVER_BG};
          color: ${TEXT};
          border-color: ${BORDER_STRONG};
        }

        &.on {
          background: ${CONTROL_ACTIVE_BG};
          color: ${TEXT};
          border-color: ${BORDER_INTERACTIVE};
        }

        &.on:hover {
          border-color: ${TEXT};
        }

        &.on.low {
          background: ${CONTROL_BG};
          color: ${WARN};
          border-color: ${WARN};
        }

        &.on.low:hover {
          background: ${CONTROL_HOVER_BG};
          border-color: ${WARN};
        }
      }
    }
  }

  @media (max-width: ${READOUTS_STACK_MAX}px) {
    .stats .readouts {
      flex-direction: column;
      align-items: stretch;
    }
  }

  @media (max-width: ${ROW_STACKS_MAX}px) {
    .torrent .main, .sample .main {
      flex-wrap: wrap;
    }

    .torrent .side, .sample .side {
      flex-basis: 100%;
      flex-wrap: wrap;
      justify-content: flex-start;
    }

    .torrent .actions, .sample .actions {
      justify-content: flex-start;
    }

    .sample .actions {
      flex: 1;
    }
  }

  @media (max-width: ${PHONE_MAX}px) {
    header {
      --gap: 8px;
      gap: var(--gap);
      padding: 8px;

      .logo img {
        height: 24px;
      }

      form {
        min-width: 100px;
      }

      .field {
        padding-block: 3px;

        input:not([type='file']) {
          box-sizing: border-box;
          height: 30px;
          padding-block: 0;
        }
      }

      .icon, .tool {
        width: 30px;
        height: 30px;
      }

      .logo { order: -2; }
      .create { order: -1; }
      .settings, > .plugins { order: 1; }

      @media (width < 375px) {
        --gap: 4px;
      }

      &[data-plugins-wrapped] {
        padding-bottom: calc(8px + 30px + 4px);

        > .plugins {
          bottom: 8px;
          inset-inline-end: 8px;
        }
      }

      @media (width < 360px) {
        iframe, .account-pending {
          transform: scale(0.78);
          margin: 0 -15px;
        }
      }

      &[data-folded] {
        .field {
          flex: none;
          position: relative;
          padding-inline: 2px;

          .glyph {
            display: block;
            position: absolute;
            inset-inline-start: 9px;
            top: calc(50% - 8px);
            width: 16px;
            height: 16px;
            color: ${TEXT_MUTED};
            pointer-events: none;
          }

          input:not([type='file']) {
            flex: 0 0 30px;
            width: 30px;
            padding-inline: 30px 0;

            &::placeholder { color: transparent; }
          }

          &:dir(rtl) input:not([type='file']):dir(ltr), &:dir(ltr) input:not([type='file']):dir(rtl) {
            padding-inline: 0 30px;
          }

          .sep {
            margin: 0 1px;
          }
        }

        &:not([data-searching]) .field {
          .clear, .sep, .plugin, .plugin-more { display: none; }

          &[data-held] {
            .glyph { color: ${TEXT}; }

            &::after {
              content: '';
              position: absolute;
              top: 5px;
              inset-inline-start: 22px;
              width: 8px;
              height: 8px;
              border-radius: 50%;
              background: ${EMPHASIS};
              box-shadow: 0 0 0 2px ${SUNKEN_BG};
              pointer-events: none;
            }
          }
        }

        &[data-searching] {
          .field {
            position: absolute;
            inset-block: 8px;
            inset-inline: calc(8px + 24px + var(--gap)) 8px;

            input:not([type='file']) {
              flex: 1 1 auto;

              &::placeholder { color: ${TEXT_MUTED}; }
            }
          }

          > :not(.logo, form) {
            opacity: 0;
            pointer-events: none;
          }

          &[data-plugins-wrapped] > .plugins {
            top: auto;
            inset-inline-start: auto;
            opacity: 1;
            pointer-events: auto;
          }
        }
      }
    }

    main:not(:has(~ section)) {
      min-height: 24rem;
    }

    .stats {
      margin: 10px 16px 0;
      padding: 10px 12px;

      .readouts {
        gap: 6px 16px;
      }

      .line {
        gap: 16px;
      }

      .stat label, .stat .name {
        font-size: 0.6rem;
      }

      .stat strong {
        font-size: 0.85rem;
      }

      .stat.big strong {
        font-size: 1.15rem;
      }

      .graph, .inbound, .dht {
        display: none;
      }
    }

    footer {
      column-gap: 10px;

      .folder > span {
        flex: 1 1 0;
        min-width: 2em;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .folder button {
        flex: none;
        > span { display: none; }
        &::before { content: attr(data-arrow); }
      }
    }

    .torrent .spark {
      display: none;
    }

    .torrent .poster, .sample .poster {
      width: 96px;
      min-height: 64px;
    }

    .torrent.group-row .poster.group-poster {
      padding-top: 6px;

      .folder-tab {
        height: 7px;
      }
    }

    .group-children {
      margin-inline-start: 10px;
      padding-inline-start: 8px;
    }
  }
`
