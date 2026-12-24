import { useMemo, useRef, useState } from 'react'
import { useIntl } from 'react-intl'
import { css } from '@emotion/react'

import {
  BORDER, BORDER_STRONG, CONTROL_BG, CONTROL_HOVER_BG, DANGER, EMPHASIS, EMPHASIS_HOVER, HOVER_WASH,
  SURFACE_BG,
  TEXT, TEXT_MUTED, TEXT_ON_LIGHT, WARN,
} from '../theme'

import { Blocks } from './blocks'
import { Modal } from './modal'
import { PersistOffer } from './persist-offer'

import type { AddChoices } from '../torrent/add-options'
import type { PersistState } from '../torrent/storage-permission'
import type { StorageUsage } from '../torrent/use-storage-usage'

import {
  choicesProblem, selectAll, selectedBytes, selectNone, toggleFile,
} from '../torrent/add-options'
import { plainName } from '../torrent/magnet'
import { getHumanReadableByteString } from '../utils/bytes'

// `.primary` sets its hover colours again: `button:hover:not(:disabled)` out-specifies it, and would put a light label
// on the light fill
// `.files` has one height for every list and for none yet, or Add would move from under the pointer as the list comes in. In a
// narrow window the line above it wraps with its figures too, so the question fills the window there and `.files` takes the rest.
const style = css`
  width: 100%;
  max-width: 760px;

  .card {
    max-height: calc(100dvh - 32px);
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
      word-break: break-word;
    }

    .from {
      margin: 6px 0 0;
      font-size: 0.8rem;
      color: ${TEXT_MUTED};

      b { color: ${TEXT}; }
    }
  }

  .body {
    padding: 18px 24px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .group {
    display: flex;
    flex-direction: column;
    gap: 8px;

    > label {
      font-size: 0.7rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: ${TEXT_MUTED};
    }
  }

  .files {
    border: 1px solid ${BORDER};
    border-radius: 6px;
    height: 180px;
    overflow-y: auto;
  }

  @media (max-width: 700px) {
    .card { height: 100dvh; }
    .body { flex: auto; }
    .group:has(.files) { flex: 1 0 auto; }
    .files { flex: 1 0 180px; }
    /* a line of its own before the list is there, and whatever is picked: on it or off it, the list below would move */
    .bulk .count { flex: 1 0 100%; min-height: 1lh; line-height: 1.5; text-align: end; }
  }

  .file {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 7px 12px;
    font-size: 0.85rem;
    border-top: 1px solid ${BORDER};
    cursor: pointer;

    &:hover { background: ${HOVER_WASH}; }

    input { accent-color: ${EMPHASIS}; flex-shrink: 0; }

    .path {
      flex: 1;
      min-width: 0;
      word-break: break-word;
      .dir { color: ${TEXT_MUTED}; }
    }

    .size {
      flex-shrink: 0;
      color: ${TEXT_MUTED};
      font-variant-numeric: tabular-nums;
    }

    &.off .path { color: ${TEXT_MUTED}; text-decoration: line-through; }
  }

  .block:first-of-type > .file:first-of-type { border-top: none; }

  .bulk {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;

    button { white-space: nowrap; }

    .count {
      margin-inline-start: auto;
      font-size: 0.8rem;
      color: ${TEXT_MUTED};
      font-variant-numeric: tabular-nums;
    }
  }

  .toggles {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    gap: 10px 20px;
  }

  .check {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    font-size: 0.85rem;
    cursor: pointer;
    line-height: 1.4;

    input { accent-color: ${EMPHASIS}; margin-top: 2px; flex-shrink: 0; }
  }

  .waiting {
    margin: 0;
    padding: 7px 12px;
    font-size: 0.85rem;
    color: ${TEXT_MUTED};
  }

  .fit {
    margin: 0 24px 2px;
    padding: 12px 14px;
    border: 1px solid ${WARN};
    border-radius: 6px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 0.85rem;

    strong { color: ${WARN}; font-weight: 600; }
    span { color: ${TEXT_MUTED}; line-height: 1.5; }
    button { align-self: flex-start; }
  }

  .problem {
    font-size: 0.85rem;
    color: ${DANGER};
  }

  footer {
    padding: 14px 24px 18px;
    border-top: 1px solid ${BORDER};
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;

    .spacer { margin-inline-start: auto; }

    @media (max-width: 480px) {
      .check { flex-basis: 100%; }
    }
  }

  button {
    font: inherit;
    font-size: 0.85rem;
    padding: 8px 18px;
    border-radius: 6px;
    border: 1px solid ${BORDER};
    background: ${CONTROL_BG};
    color: ${TEXT_MUTED};
    cursor: pointer;

    &:hover:not(:disabled) { background: ${CONTROL_HOVER_BG}; border-color: ${BORDER_STRONG}; color: ${TEXT}; }
    &:disabled { opacity: 0.45; cursor: default; }

    &.primary {
      background: ${EMPHASIS};
      border-color: ${EMPHASIS};
      color: ${TEXT_ON_LIGHT};
      font-weight: 600;

      &:hover:not(:disabled) {
        background: ${EMPHASIS_HOVER};
        border-color: ${EMPHASIS_HOVER};
        color: ${TEXT_ON_LIGHT};
      }
    }

    &.small { padding: 5px 12px; font-size: 0.78rem; }
  }
`

const FilePath = ({ path: raw }: { path: string }) => {
  const path = plainName(raw)
  const cut = path.lastIndexOf('/')
  return cut < 0
    ? <>{path}</>
    : <><span className="dir">{path.slice(0, cut + 1)}</span>{path.slice(cut + 1)}</>
}

export const AddTorrentDialog = ({
  name, from, files, choices, onChoices, folderName, folderReady, external, onConfirm, onCancel, onNeverAsk,
  storage, persist, onAskPersist,
}: {
  name: string
  from?: string | null
  /** Each at its engine index. Empty until the engine has read a magnet's, which carries none: Add then takes them all. */
  files: { name: string, size: number, index: number }[]
  choices: AddChoices
  onChoices: (choices: AddChoices) => void
  folderName?: string
  folderReady?: boolean
  /** Not the person's own add: says where it came from, and a key pressed as it opens turns it down. */
  external?: boolean
  onConfirm: () => void
  onCancel: () => void
  /** Absent where no setting may switch the question off. */
  onNeverAsk?: () => void
  /** Null or absent until measured, which hides the notice: there is no safe default for a limit. */
  storage?: StorageUsage | null
  persist?: PersistState
  onAskPersist?: () => void
}) => {
  const intl = useIntl()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  const [neverAsk, setNeverAsk] = useState(false)

  const ready = files.length > 0
  const problem = ready ? choicesProblem(choices) : null
  const total = files.reduce((n, f) => n + f.size, 0)
  const selected = selectedBytes(choices, files)
  const chosen = useMemo(() => new Set(choices.files), [choices.files])

  // At zero at least: the used bytes are a walk of the file system and the limit is the engine's, so the two can cross.
  // Shown and never enforced, since eviction, a folder or persistent storage can still make the room.
  const room = storage ? Math.max(0, storage.limitBytes - storage.usedBytes) : null
  const shortfall = room !== null && selected > room ? { room } : null

  const set = (patch: Partial<AddChoices>) => onChoices({ ...choices, ...patch })

  const confirm = () => {
    if (problem) return
    if (neverAsk) onNeverAsk?.()
    onConfirm()
  }

  return (
    <Modal labelledBy="add-torrent-title" onClose={onCancel} initialFocus={external ? cancelRef : addRef}>
      <div css={style}>
      <div className="card">
        <header>
          <h2 id="add-torrent-title" dir="auto">{name}</h2>
          {external && (
            <p className="from">
              {from
                ? intl.formatMessage({ id: 'Sent here by {from}', defaultMessage: 'Sent here by {from}' }, { from: <b>{from}</b> })
                : intl.formatMessage({ id: 'Opened from a link', defaultMessage: 'Opened from a link' })}
            </p>
          )}
        </header>

        <div className="body">
          <div className="group">
            <label>{intl.formatMessage({ id: 'Files', defaultMessage: 'Files' })}</label>
            <div className="bulk">
              <button className="small" disabled={!ready} onClick={() => onChoices(selectAll(choices, files))}>{intl.formatMessage({ id: 'Select all', defaultMessage: 'Select all' })}</button>
              <button className="small" disabled={!ready} onClick={() => onChoices(selectNone(choices))}>{intl.formatMessage({ id: 'Select none', defaultMessage: 'Select none' })}</button>
              <span className="count">
                {ready && intl.formatMessage({
                  id: '{count, plural, one {{selected} of {total}, {picked} of {count} files} other {{selected} of {total}, {picked} of {count} files}}',
                  defaultMessage: '{count, plural, one {{selected} of {total}, {picked} of {count} files} other {{selected} of {total}, {picked} of {count} files}}',
                }, {
                  selected: getHumanReadableByteString(selected, true),
                  total: getHumanReadableByteString(total, true),
                  picked: choices.files.length,
                  count: files.length,
                })}
              </span>
            </div>
            <div className="files">
              {!ready && <p className="waiting">{intl.formatMessage({ id: 'Loading the file list...', defaultMessage: 'Loading the file list...' })}</p>}
              <Blocks items={files}>
                {(file) => {
                  const on = chosen.has(file.index)
                  return (
                    <label className={on ? 'file' : 'file off'} key={file.index}>
                      <input type="checkbox" checked={on} onChange={() => onChoices(toggleFile(choices, file.index))}/>
                      <span className="path" dir="auto"><FilePath path={file.name}/></span>
                      <span className="size">{getHumanReadableByteString(file.size, true)}</span>
                    </label>
                  )
                }}
              </Blocks>
            </div>
            {problem && <p className="problem">{problem}</p>}
          </div>

          {folderReady && (
            <div className="group">
              <label>{intl.formatMessage({ id: 'Where the files go', defaultMessage: 'Where the files go' })}</label>
              <div className="toggles">
                <label className="check">
                  <input
                    type="radio"
                    name="add-location"
                    checked={choices.location === 'browser'}
                    onChange={() => set({ location: 'browser' })}
                  />
                  <span>{intl.formatMessage({ id: 'Browser storage', defaultMessage: 'Browser storage' })}</span>
                </label>
                <label className="check">
                  <input
                    type="radio"
                    name="add-location"
                    checked={choices.location === 'folder'}
                    onChange={() => set({ location: 'folder' })}
                  />
                  <span dir={folderName ? 'auto' : undefined}>{folderName ?? intl.formatMessage({ id: 'Your folder', defaultMessage: 'Your folder' })}</span>
                </label>
              </div>
            </div>
          )}

          <div className="group">
            <label>{intl.formatMessage({ id: 'How it starts', defaultMessage: 'How it starts' })}</label>
            <div className="toggles">
              <label className="check">
                <input type="checkbox" checked={choices.start} onChange={(e) => set({ start: e.currentTarget.checked })}/>
                <span>{intl.formatMessage({ id: 'Start downloading', defaultMessage: 'Start downloading' })}</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={choices.sequential} onChange={(e) => set({ sequential: e.currentTarget.checked })}/>
                <span>{intl.formatMessage({ id: 'Download in sequential order', defaultMessage: 'Download in sequential order' })}</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={choices.firstLast} onChange={(e) => set({ firstLast: e.currentTarget.checked })}/>
                <span>{intl.formatMessage({ id: 'Download first and last pieces first', defaultMessage: 'Download first and last pieces first' })}</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={choices.topOfQueue} onChange={(e) => set({ topOfQueue: e.currentTarget.checked })}/>
                <span>{intl.formatMessage({ id: 'Put it first', defaultMessage: 'Put it first' })}</span>
              </label>
            </div>
          </div>
        </div>

        {/* outside .body, which scrolls: a long file list would push it out of sight */}
        {shortfall && (
          <div className="fit" role="status">
            <strong>{intl.formatMessage({ id: 'Bigger than the room left', defaultMessage: 'Bigger than the room left' })}</strong>
            <span>
              {intl.formatMessage({ id: '{selected} selected, {free} free', defaultMessage: '{selected} selected, {free} free' }, {
                selected: getHumanReadableByteString(selected, true),
                free: getHumanReadableByteString(shortfall.room, true),
              })}
            </span>
            {persist && onAskPersist && <PersistOffer persist={persist} onAsk={onAskPersist}/>}
          </div>
        )}

        <footer>
          {onNeverAsk && (
            <label className="check">
              <input type="checkbox" checked={neverAsk} onChange={(e) => setNeverAsk(e.currentTarget.checked)}/>
              <span>{intl.formatMessage({ id: 'Don\'t ask again', defaultMessage: 'Don\'t ask again' })}</span>
            </label>
          )}
          <span className="spacer"/>
          <button ref={cancelRef} onClick={onCancel}>{intl.formatMessage({ id: 'Cancel', defaultMessage: 'Cancel' })}</button>
          <button ref={addRef} className="primary" onClick={confirm} disabled={!!problem}>{intl.formatMessage({ id: 'Add torrent', defaultMessage: 'Add torrent' })}</button>
        </footer>
      </div>
      </div>
    </Modal>
  )
}

export default AddTorrentDialog
