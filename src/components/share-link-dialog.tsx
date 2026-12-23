import type { ShareSubject } from '../torrent/torrent-file'

import { css } from '@emotion/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useIntl } from 'react-intl'

import type { EmbedMode } from '../router/file-selection'

import {
  BORDER,
  BORDER_INTERACTIVE,
  BORDER_STRONG,
  CONTROL_ACTIVE_BG,
  CONTROL_BG,
  CONTROL_HOVER_BG,
  EMPHASIS,
  EMPHASIS_HOVER,
  FOCUS_RING,
  HOVER_WASH,
  SUNKEN_BG,
  SURFACE_BG,
  TEXT,
  TEXT_FAINT,
  TEXT_MUTED,
  TEXT_ON_LIGHT,
  WARN,
} from '../theme'
import { embedIframe, embedPath, embedUrl } from '../router/embed-link'
import { canOfferWatch, pickVideoFile } from '../torrent/watch'
import { getHumanReadableByteString } from '../utils/bytes'
import { Blocks } from './blocks'
import { Modal } from './modal'

// `.file-button`'s input stays in the layout at 1px, since `display: none` would take it out of the tab order.
// `[data-on]:hover` is spelled out because the generic `button:hover` ties with `[data-on]` and comes later, and
// `.primary` sets its hover colours again because `button:hover:not(:disabled)` out-specifies it.
const style = css`
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;

  .card {
    width: min(760px, calc(100vw - 32px));
    max-height: calc(100vh - 48px);
    display: flex;
    flex-direction: column;
    background: ${SURFACE_BG};
    border: 1px solid ${BORDER_STRONG};
    border-radius: 8px;
    color: ${TEXT};
    font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  }

  header {
    padding: 20px 24px 14px;
    border-bottom: 1px solid ${BORDER};

    h2 {
      margin: 0;
      font-size: 1.05rem;
      font-weight: 600;
    }
  }

  .body {
    padding: 18px 24px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  form.ask {
    display: flex;
    gap: 8px;

    input {
      flex: 1;
      min-width: 0;
      background: ${SUNKEN_BG};
      border: 1px solid ${BORDER_INTERACTIVE};
      border-radius: 6px;
      padding: 9px 14px;
      color: ${TEXT};
      font-family: inherit;
      font-size: 0.85rem;
      text-overflow: ellipsis;
      outline: none;
      transition: border-color 120ms ease, box-shadow 120ms ease;

      &::placeholder { color: ${TEXT_MUTED}; }

      &:focus {
        border-color: ${FOCUS_RING};
        box-shadow: 0 0 0 3px ${FOCUS_RING};
      }
    }
  }

  .or {
    display: flex;
    align-items: center;
    gap: 12px;
    color: ${TEXT_FAINT};
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.08em;

    &::before, &::after {
      content: '';
      flex: 1;
      height: 1px;
      background: ${BORDER};
    }
  }

  .drop {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 26px 16px;
    border: 2px dashed ${BORDER_INTERACTIVE};
    border-radius: 8px;
    color: ${TEXT_MUTED};
    font-size: 0.85rem;
    text-align: center;
    transition: border-color 120ms ease, background 120ms ease, color 120ms ease;

    &[data-drop] {
      border-color: ${EMPHASIS};
      background: ${HOVER_WASH};
      color: ${TEXT};
    }
  }

  .file-button {
    position: relative;
    overflow: hidden;

    input[type='file'] {
      position: absolute;
      inset-block-start: 0;
      inset-inline-start: 0;
      width: 1px;
      height: 1px;
      opacity: 0;
    }
  }

  .subject {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 4px 12px;

    strong {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.95rem;
    }

    .size {
      flex: none;
      font-size: 0.8rem;
      color: ${TEXT_MUTED};
      font-variant-numeric: tabular-nums;
    }
  }

  select {
    flex: 1;
    min-width: 0;
    max-width: 420px;
    background: ${SUNKEN_BG};
    border: 1px solid ${BORDER_INTERACTIVE};
    border-radius: 6px;
    padding: 7px 14px;
    color: ${TEXT};
    font-family: inherit;
    font-size: 0.8rem;
    outline: none;
    cursor: pointer;

    &:focus {
      border-color: ${FOCUS_RING};
      box-shadow: 0 0 0 3px ${FOCUS_RING};
    }
  }

  .opt {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 12px;

    > label {
      flex: none;
      min-width: 62px;
      font-size: 0.65rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: ${TEXT_MUTED};
    }
  }

  .seg {
    display: flex;
    gap: 4px;
    padding: 3px;
    border: 1px solid ${BORDER};
    border-radius: 6px;
    background: ${SUNKEN_BG};

    button {
      border: none;
      border-radius: 4px;
      background: none;
      color: ${TEXT_MUTED};
      padding: 5px 14px;
      font-size: 0.78rem;
      font-weight: 700;

      &:hover { color: ${TEXT}; }

      &[data-on],
      &[data-on]:hover {
        background: ${CONTROL_ACTIVE_BG};
        color: ${TEXT};
      }
    }
  }

  .files {
    width: 100%;

    summary {
      cursor: pointer;
      color: ${TEXT_MUTED};
      font-size: 0.8rem;
      user-select: none;
      padding: 4px 0;
      &:hover { color: ${TEXT}; }
    }

    .list {
      max-height: 200px;
      overflow-y: auto;
      padding-inline-end: 8px;
      margin-top: 4px;
    }

    .file {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 5px 0;
      border-top: 1px solid ${BORDER};
      font-size: 0.8rem;

      input {
        flex: none;
        accent-color: ${EMPHASIS};
      }

      .name {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
        color: ${TEXT};
      }

      .size {
        flex: none;
        color: ${TEXT_MUTED};
        font-variant-numeric: tabular-nums;
      }
    }

    .bulk {
      display: flex;
      gap: 6px;
      padding: 4px 0;
    }
  }

  .out {
    display: flex;
    align-items: center;
    gap: 8px;

    code {
      flex: 1;
      min-width: 0;
      overflow-x: auto;
      white-space: nowrap;
      background: ${SUNKEN_BG};
      border: 1px solid ${BORDER};
      border-radius: 6px;
      padding: 8px 16px;
      color: ${TEXT};
      font-size: 0.78rem;
    }

    a {
      flex: none;
      border-radius: 6px;
      padding: 8px 16px;
      font-size: 0.8rem;
      font-weight: 700;
      text-decoration: none;
      border: 1px solid ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT_MUTED};

      &:hover { background: ${CONTROL_HOVER_BG}; color: ${TEXT}; }
    }
  }

  .snippet {
    summary {
      cursor: pointer;
      color: ${TEXT_MUTED};
      font-size: 0.8rem;
      user-select: none;
      &:hover { color: ${TEXT}; }
    }

    .out { margin-top: 8px; }

    pre {
      flex: 1;
      min-width: 0;
      margin: 0;
      overflow-x: auto;
      background: ${SUNKEN_BG};
      border: 1px solid ${BORDER};
      border-radius: 6px;
      padding: 10px 14px;
      color: ${TEXT};
      font-size: 0.72rem;
      line-height: 1.5;
    }
  }

  .warn {
    font-size: 0.8rem;
    color: ${WARN};
  }

  footer {
    padding: 14px 24px 18px;
    border-top: 1px solid ${BORDER};
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;

    .spacer { margin-inline-start: auto; }
  }

  button, .file-button {
    font: inherit;
    font-size: 0.85rem;
    padding: 8px 18px;
    border-radius: 6px;
    border: 1px solid ${BORDER};
    background: ${CONTROL_BG};
    color: ${TEXT_MUTED};
    cursor: pointer;

    &:hover:not(:disabled) { background: ${CONTROL_HOVER_BG}; color: ${TEXT}; }
    &:disabled { opacity: 0.45; cursor: default; }

    &.primary {
      background: ${EMPHASIS};
      border-color: ${EMPHASIS};
      color: ${TEXT_ON_LIGHT};
      font-weight: 600;

      &:hover:not(:disabled) { background: ${EMPHASIS_HOVER}; border-color: ${EMPHASIS_HOVER}; color: ${TEXT_ON_LIGHT}; }
    }

    &.small { padding: 5px 12px; font-size: 0.78rem; }
  }

  @media (max-width: 700px) {
    .opt > label { min-width: 0; }
  }
`

const leaf = (path: string) => path.split('/').pop() || path

type Props = {
  /** Null asks for one. */
  torrent: ShareSubject | null
  dragging: boolean
  onMagnet: (text: string) => void
  onFiles: (files: Iterable<File>) => void
  onClear: () => void
  onClose: () => void
  onToast: (message: string) => void
}

export const ShareLinkDialog = ({ torrent, dragging, onMagnet, onFiles, onClear, onClose, onToast }: Props) => {
  const intl = useIntl()
  // Download by default: it works for every torrent, also for one with nothing to play
  const [mode, setMode] = useState<EmbedMode>('download')
  const [input, setInput] = useState('')
  const fieldRef = useRef<HTMLInputElement>(null)

  const files = torrent?.files
  const fileCount = files?.length ?? 0
  // Pads included: `compileFileSelection` drops any index at or above this count, so the content count would silently
  // narrow the link's selection.
  const engineFileCount = torrent?.fileCount ?? 0

  // Engine indices. Null is every file, so the link stays whole-torrent as files appear.
  const [picked, setPicked] = useState<number[] | null>(null)
  const [watchIndex, setWatchIndex] = useState<number | null>(null)

  useEffect(() => { setPicked(null); setWatchIndex(null) }, [torrent?.magnet])

  useEffect(() => { if (torrent) setInput('') }, [torrent])

  // `pickVideoFile` answers with a position in this pad-filtered list, so it is translated back to the engine's index
  const defaultWatch = useMemo(
    () => (files?.length ? files[pickVideoFile(files)]?.index ?? 0 : 0),
    [files],
  )
  const fileIndex = watchIndex ?? defaultWatch

  // by engine index, never 0..n-1: on a padded torrent those positions name other files
  const indices = useMemo(() => picked ?? (files?.map((f) => f.index) ?? []), [picked, files])
  const chosen = useMemo(() => new Set(indices), [indices])

  // a magnet whose file list has not arrived keeps Watch: not known yet is not the same as no video
  const watchable = canOfferWatch(files ?? undefined)

  useEffect(() => { if (!watchable) setMode('download') }, [watchable])

  const link = useMemo(
    () => (torrent?.magnet
      ? { magnet: torrent.magnet, mode, indices, fileCount: engineFileCount, fileIndex: watchIndex ?? undefined }
      : null),
    [torrent?.magnet, mode, indices, engineFileCount, watchIndex],
  )

  const empty = mode === 'download' && fileCount > 0 && indices.length === 0
  // null when the magnet cannot be encoded
  const url = (link && !empty ? embedUrl(link) : '') ?? ''
  const path = (link && !empty ? embedPath(link) : '') ?? ''
  const snippet = (link && !empty ? embedIframe(link) : '') ?? ''

  const copy = (text: string, copied: string, refused: string) => {
    navigator.clipboard.writeText(text)
      .then(() => onToast(copied))
      .catch(() => onToast(refused))
  }

  const toggle = (index: number) =>
    setPicked((prev) => {
      const set = new Set(prev ?? files?.map((f) => f.index))
      if (set.has(index)) set.delete(index)
      else set.add(index)
      return [...set].sort((a, b) => a - b)
    })

  const submitMagnet = (event: React.FormEvent) => {
    event.preventDefault()
    const text = input.trim()
    if (text) onMagnet(text)
  }

  const subject = torrent && (
    <div className="subject">
      <strong dir="auto">{torrent.name}</strong>
      <span className="size">
        {fileCount > 0
          ? intl.formatMessage({
            id: '{count, plural, one {{size} · {count} file} other {{size} · {count} files}}',
            defaultMessage: '{count, plural, one {{size} · {count} file} other {{size} · {count} files}}',
          }, { size: getHumanReadableByteString(torrent.size), count: fileCount })
          : getHumanReadableByteString(torrent.size)}
      </span>
    </div>
  )

  return (
    <Modal labelledBy="share-link-title" onClose={onClose} initialFocus={fieldRef}>
      <div css={style}>
        <div className="card">
          <header>
            <h2 id="share-link-title">{intl.formatMessage({ id: 'Share link', defaultMessage: 'Share link' })}</h2>
          </header>

          <div className="body">
            {!torrent
              ? (
                <>
                  <form className="ask" onSubmit={submitMagnet}>
                    <input
                      ref={fieldRef}
                      type="text"
                      value={input}
                      onChange={(e) => setInput(e.currentTarget.value)}
                      placeholder={intl.formatMessage({ id: 'Paste a magnet link', defaultMessage: 'Paste a magnet link' })}
                      aria-label={intl.formatMessage({ id: 'Magnet link', defaultMessage: 'Magnet link' })}
                      spellCheck={false}
                    />
                    <button type="submit" className="primary" disabled={!input.trim()}>{intl.formatMessage({ id: 'Make link', defaultMessage: 'Make link' })}</button>
                  </form>

                  <div className="or">{intl.formatMessage({ id: 'or', defaultMessage: 'or' })}</div>

                  {/* no drop handler of its own: the window's listener takes a drop anywhere, and a second one would
                      add the file twice */}
                  <div className="drop" data-drop={dragging || undefined}>
                    <span>{intl.formatMessage({ id: 'Drop a .torrent file', defaultMessage: 'Drop a .torrent file' })}</span>
                    <label className="file-button">
                      {intl.formatMessage({ id: 'Choose a file', defaultMessage: 'Choose a file' })}
                      <input
                        type="file"
                        accept=".torrent,application/x-bittorrent"
                        multiple
                        onChange={(e) => { if (e.currentTarget.files?.length) onFiles(e.currentTarget.files); e.currentTarget.value = '' }}
                      />
                    </label>
                  </div>
                </>
              )
              : torrent.private
              ? (
                <>
                  {subject}
                  <span className="warn">{intl.formatMessage({ id: 'No share link for a private torrent.', defaultMessage: 'No share link for a private torrent.' })}</span>
                </>
              )
              : (
                <>
                  {subject}

                  {/* one option is not a choice, so nothing to press is offered when Watch is out */}
                  {watchable && (
                    <div className="opt">
                      <label id="share-mode">{intl.formatMessage({ id: 'The link', defaultMessage: 'The link' })}</label>
                      <div className="seg" role="group" aria-labelledby="share-mode">
                        <button type="button" data-on={mode === 'watch' || undefined} aria-pressed={mode === 'watch'} onClick={() => setMode('watch')}>{intl.formatMessage({ id: 'Watch', defaultMessage: 'Watch' })}</button>
                        <button type="button" data-on={mode === 'download' || undefined} aria-pressed={mode === 'download'} onClick={() => setMode('download')}>{intl.formatMessage({ id: 'Download#verb', defaultMessage: 'Download', description: 'verb' })}</button>
                      </div>
                    </div>
                  )}

                  {/* a one-file link is the same either way: neither `files` nor `fileIndex` would be written */}
                  {fileCount < 2
                    ? null
                    : mode === 'watch'
                      ? (
                        <div className="opt">
                          <label htmlFor="share-file">{intl.formatMessage({ id: 'File', defaultMessage: 'File' })}</label>
                          {/* one file, because the player reads fileIndex and ignores a set entirely */}
                          <select
                            id="share-file"
                            value={fileIndex}
                            onChange={(e) => setWatchIndex(Number(e.currentTarget.value))}
                          >
                            {files!.map((f) => (
                              <option key={f.index} value={f.index}>
                                {intl.formatMessage({ id: '{name} · {size}', defaultMessage: '{name} · {size}' }, { name: leaf(f.name), size: getHumanReadableByteString(f.size) })}
                              </option>
                            ))}
                          </select>
                        </div>
                      )
                      : (
                        <details className="files">
                          <summary>
                            {indices.length === fileCount
                              ? intl.formatMessage({ id: '{count, plural, one {All {count} files} other {All {count} files}}', defaultMessage: '{count, plural, one {All {count} files} other {All {count} files}}' }, { count: fileCount })
                              : intl.formatMessage({ id: '{count, plural, one {{picked} of {count} files} other {{picked} of {count} files}}', defaultMessage: '{count, plural, one {{picked} of {count} files} other {{picked} of {count} files}}' }, { picked: indices.length, count: fileCount })}
                          </summary>
                          <div className="bulk">
                            <button type="button" className="small" onClick={() => setPicked(null)}>{intl.formatMessage({ id: 'All', defaultMessage: 'All' })}</button>
                            <button type="button" className="small" onClick={() => setPicked([])}>{intl.formatMessage({ id: 'None', defaultMessage: 'None' })}</button>
                          </div>
                          <div className="list">
                            <Blocks items={files!}>
                              {(f) => (
                                <label className="file" key={f.index}>
                                  <input type="checkbox" checked={chosen.has(f.index)} onChange={() => toggle(f.index)} />
                                  <span className="name" dir="auto">{leaf(f.name)}</span>
                                  <span className="size">{getHumanReadableByteString(f.size)}</span>
                                </label>
                              )}
                            </Blocks>
                          </div>
                        </details>
                      )}

                  {!link
                    ? <span className="warn">{intl.formatMessage({ id: 'No magnet link yet.', defaultMessage: 'No magnet link yet.' })}</span>
                    : empty
                    /* an absent files= means ALL, so there is no link that means "none of them" */
                    ? <span className="warn">{intl.formatMessage({ id: 'Pick at least one file.', defaultMessage: 'Pick at least one file.' })}</span>
                    : (
                      <>
                        <div className="out">
                          <code data-testid="embed-url" dir="ltr">{url}</code>
                          <button
                            type="button"
                            className="primary"
                            onClick={() => copy(
                              url,
                              intl.formatMessage({ id: 'Link copied', defaultMessage: 'Link copied' }),
                              intl.formatMessage({ id: 'Could not copy the link. Select it and copy by hand.', defaultMessage: 'Could not copy the link. Select it and copy by hand.' }),
                            )}
                          >
                            {intl.formatMessage({ id: 'Copy', defaultMessage: 'Copy' })}
                          </button>
                          <a href={path} target="_blank" rel="noreferrer">{intl.formatMessage({ id: 'Open', defaultMessage: 'Open' })}</a>
                        </div>

                        <details className="snippet">
                          <summary>{intl.formatMessage({ id: 'Embed on a web page', defaultMessage: 'Embed on a web page' })}</summary>
                          <div className="out">
                            <pre data-testid="embed-iframe" dir="ltr">{snippet}</pre>
                            <button
                              type="button"
                              onClick={() => copy(
                                snippet,
                                intl.formatMessage({ id: 'Frame copied', defaultMessage: 'Frame copied' }),
                                intl.formatMessage({ id: 'Could not copy the frame. Select it and copy by hand.', defaultMessage: 'Could not copy the frame. Select it and copy by hand.' }),
                              )}
                            >
                              {intl.formatMessage({ id: 'Copy', defaultMessage: 'Copy' })}
                            </button>
                          </div>
                        </details>
                      </>
                    )}
                </>
              )}
          </div>

          <footer>
            {torrent && <button type="button" onClick={onClear}>{intl.formatMessage({ id: 'Use a different torrent', defaultMessage: 'Use a different torrent' })}</button>}
            <span className="spacer"/>
            <button type="button" onClick={onClose}>{intl.formatMessage({ id: 'Close', defaultMessage: 'Close' })}</button>
          </footer>
        </div>
      </div>
    </Modal>
  )
}

export default ShareLinkDialog
