import type { MouseEvent as ReactMouseEvent } from 'react'
import type { useAccount } from '../torrent/use-account'

import { FilePlus, Plus, Search, Settings as Gear, SquarePen, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useIntl } from 'react-intl'
import { Link } from 'react-router-dom'

import { AccountWidget } from '../components/account-widget'
import { hint } from '../components/hint'
import { AddFieldButtons, HeaderButtons } from '../plugins/plugin-buttons'
import { CREATE_WORDS_MIN, FIELD_FLOOR } from './home-style'
import { Route, getRoutePath } from './path'

// a brand, the same in every language
const WORDMARK = 'Ripple'
const LOGO = new URL('../assets/logo.svg', import.meta.url).href

const WORDLESS = `(width < ${CREATE_WORDS_MIN}px)`

const onWordlessChange = (changed: () => void) => {
  const query = matchMedia(WORDLESS)
  query.addEventListener('change', changed)
  return () => query.removeEventListener('change', changed)
}

/** Keeps the focus where it is through a press, so the add field neither folds nor unfolds under a button in it. */
const keepFocus = (e: ReactMouseEvent) => e.preventDefault()

type HeaderProps = {
  input: string
  setInput: (text: string) => void
  /** What the field holds is a magnet: Enter adds it, and it narrows nothing. */
  adds: boolean
  storageUnavailable: boolean
  commitMagnet: (text: string) => boolean
  addTorrentFiles: (files: Iterable<File>) => Promise<void>
  /** Something is dragged over the field, which then takes the drop itself. */
  dropping: boolean
  setFieldDrag: (over: boolean) => void
  endDrag: () => void
  acceptDrop: (data: DataTransfer | null) => void
  /** This browser can make a torrent. */
  creates: boolean
  createOpen: boolean
  setCreateOpen: (open: boolean) => void
  account: ReturnType<typeof useAccount>
  showToast: (message: string) => void
}

/** The top of the list page, with the field that adds a magnet or searches the list. */
export const HomeHeader = ({
  input, setInput, adds, storageUnavailable, commitMagnet, addTorrentFiles, dropping, setFieldDrag, endDrag, acceptDrop, creates, createOpen, setCreateOpen,
  account, showToast,
}: HeaderProps) => {
  const intl = useIntl()
  const wordless = useSyncExternalStore(onWordlessChange, () => matchMedia(WORDLESS).matches)
  const fieldRef = useRef<HTMLInputElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  // A phone's field unfolds while it or one of its buttons has the focus. Read from the document rather than from the form's
  // blur, which also fires when the window loses the focus, as the file picker opening does.
  const [searching, setSearching] = useState(false)
  const [fieldMenuOpen, setFieldMenuOpen] = useState(false)
  useEffect(() => {
    const read = () => setSearching(!!formRef.current?.contains(document.activeElement))
    document.addEventListener('focusin', read)
    document.addEventListener('focusout', read)
    return () => {
      document.removeEventListener('focusin', read)
      document.removeEventListener('focusout', read)
    }
  }, [])
  // Measured on the form, since the account's width decides its room as much as the window's. Folding moves nothing in the
  // row, so the measure holds in every state.
  const [folded, setFolded] = useState(false)
  useLayoutEffect(() => {
    const form = formRef.current
    if (!form) return
    const read = () => setFolded(form.getBoundingClientRect().width < FIELD_FLOOR)
    read()
    const observer = new ResizeObserver(read)
    observer.observe(form)
    return () => observer.disconnect()
  }, [])

  const createLabel = intl.formatMessage({ id: 'Create a torrent', defaultMessage: 'Create a torrent' })
  const settingsLabel = intl.formatMessage({ id: 'Settings', defaultMessage: 'Settings' })

  return (
    <header data-searching={searching || fieldMenuOpen || undefined} data-folded={folded || undefined}>
      <Link className="logo" to="/" aria-label={WORDMARK}>
        <img src={LOGO} alt="" width={553} height={561}/>
        <span className="wordmark">{WORDMARK}</span>
      </Link>
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault()
          if (commitMagnet(input)) setInput('')
        }}
      >
        {/* the drop handlers are on the wrapper, so the whole control is the target. The drop stops here, so `endDrag` clears
            the window's depth count, whose own listener never runs */}
        <div
          className="field"
          data-drop={dropping || undefined}
          data-held={!!input || undefined}
          onDragEnter={() => { if (!storageUnavailable) setFieldDrag(true) }}
          onDragOver={(e) => e.preventDefault()}
          onDragLeave={() => setFieldDrag(false)}
          onDrop={(e) => {
            e.preventDefault()
            e.stopPropagation()
            endDrag()
            if (!storageUnavailable) acceptDrop(e.dataTransfer)
          }}
        >
          {/* drawn over the start of the text, which is all a phone shows of it while it is folded */}
          <Search className="glyph" aria-hidden="true"/>
          <input
            ref={fieldRef}
            value={input}
            // each entry in its own direction, and the placeholder in the page's, which auto with nothing typed is not
            dir={input ? 'auto' : undefined}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') setInput('') }}
            placeholder={intl.formatMessage({ id: 'Add a magnet link, or search', defaultMessage: 'Add a magnet link, or search' })}
            aria-label={intl.formatMessage({ id: 'Add a magnet link, or search', defaultMessage: 'Add a magnet link, or search' })}
            spellCheck={false}
            disabled={storageUnavailable}
          />

          {input && (
            <button
              className="icon clear"
              type="button"
              onMouseDown={keepFocus}
              {...hint(intl.formatMessage({ id: 'Clear', defaultMessage: 'Clear' }))}
              aria-label={intl.formatMessage({ id: 'Clear', defaultMessage: 'Clear' })}
              onClick={() => { setInput(''); fieldRef.current?.focus() }}
            >
              <X/>
            </button>
          )}

          <span className="sep" aria-hidden="true"/>
          <AddFieldButtons text={input} onMouseDown={keepFocus} onMenuOpenChange={setFieldMenuOpen}/>

          <label
            className="icon file-button"
            onMouseDown={keepFocus}
            {...hint(intl.formatMessage({ id: 'Open a .torrent file', defaultMessage: 'Open a .torrent file' }))}
            aria-disabled={storageUnavailable || undefined}
          >
            <FilePlus/>
            <input
              type="file"
              aria-label={intl.formatMessage({ id: 'Open a .torrent file', defaultMessage: 'Open a .torrent file' })}
              accept=".torrent,application/x-bittorrent"
              multiple
              disabled={storageUnavailable}
              onChange={(e) => {
                const picked = e.currentTarget.files
                if (picked?.length) void addTorrentFiles(picked)
                // cleared so choosing the SAME file again still fires a change event
                e.currentTarget.value = ''
              }}
            />
          </label>

          {/* disabled on an empty field rather than accepting the click and doing nothing with it */}
          <button
            className="icon go"
            type="submit"
            onMouseDown={keepFocus}
            {...hint(intl.formatMessage({ id: 'Add this magnet link', defaultMessage: 'Add this magnet link' }))}
            aria-label={intl.formatMessage({ id: 'Add', defaultMessage: 'Add' })}
            disabled={storageUnavailable || !adds}
          >
            <Plus/>
          </button>
        </div>
      </form>
      <HeaderButtons/>
      {creates && (
        <button
          className="tool create"
          type="button"
          aria-label={createLabel}
          aria-expanded={createOpen}
          {...hint(wordless ? createLabel : null)}
          onClick={() => setCreateOpen(!createOpen)}
        >
          <SquarePen/>
          <span>{createLabel}</span>
        </button>
      )}
      <Link className="tool settings" to={getRoutePath(Route.SETTINGS)} aria-label={settingsLabel} {...hint(settingsLabel)}><Gear/></Link>
      <AccountWidget onToast={showToast} account={account}/>
    </header>
  )
}
