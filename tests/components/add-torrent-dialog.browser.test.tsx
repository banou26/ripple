import type { PersistState } from '../../src/torrent/storage-permission'
import type { TorrentFile } from '../../src/torrent/types'

import { useState } from 'react'
import { page, userEvent } from '@vitest/browser/context'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { defaultChoices, selectNone } from '../../src/torrent/add-options'

import { AddTorrentDialog } from '../../src/components/add-torrent-dialog'
import { IntlRoot } from '../../src/i18n'
import { showEnglish, showIn } from '../i18n/show-in'
import { wordsIn } from '../i18n/words-in'

import de from '../../src/locales/de.json'

const CATALOGUES = import.meta.glob<Record<string, string>>('../../src/locales/*.json', { import: 'default', eager: true })

/**
 * "This will not fit", said where the decision is made.
 *
 * The case it was written for: a browser hands this origin a budget of its own choosing, measured at
 * a flat 10 GiB on Chrome 151 with 2.8 TiB free (2026-08-30), and until now nothing said a word
 * about it until the download had already stopped part way through. The dialog is the one screen
 * where the size is known and nothing has been written yet.
 *
 * What is worth pinning here is mostly what the notice must NOT do. It must not block the add, since
 * eviction, the folder route and the persistent-storage ask can each make room, and someone who
 * knows that is not making a mistake. It must not appear for a selection that fits. It must not
 * offer a button on a browser that has already answered, which on Chromium is every browser. And a
 * caller that has no storage reading to give it must get silence rather than a guess.
 */

const GB = 1_000_000_000

const files = (...sizes: number[]): TorrentFile[] =>
  sizes.map((size, index) => ({ name: `file-${index}.mkv`, size, index }))

const asking = (over: Partial<PersistState> = {}): PersistState => ({
  persisted: false,
  permission: 'prompt',
  attempted: false,
  granted: null,
  ...over,
})

type Props = Parameters<typeof AddTorrentDialog>[0]

const mount = (over: Partial<Props> = {}) => {
  const list = over.files ?? files(4.5 * GB)
  const onConfirm = vi.fn()
  const onAskPersist = vi.fn()
  render(
    <AddTorrentDialog
      name="Big Buck Bunny"
      files={list}
      choices={defaultChoices({ files: list, location: 'browser' })}
      onChoices={() => {}}
      onConfirm={onConfirm}
      onCancel={() => {}}
      // 1.2 GB of room left, against a 4.5 GB selection unless a test says otherwise
      storage={{ usedBytes: 8_800_000_000, limitBytes: 10_000_000_000 }}
      persist={asking()}
      onAskPersist={onAskPersist}
      {...over}
    />,
    { wrapper: IntlRoot },
  )
  return { onConfirm, onAskPersist }
}

const notice = () => document.querySelector('.fit')
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('button')]
const named = (label: string) => buttons().find((b) => b.textContent === label)

describe('the add dialog when the selection is bigger than the room left', () => {
  it('states both figures rather than only that it is too big', async () => {
    mount()
    // polled rather than read straight: the notice arrives with the modal's portal, one turn later
    await expect.poll(() => notice()?.textContent).toContain('4.5 GB')
    expect(notice()?.textContent).toContain('1.2 GB')
  })

  it('says nothing at all about a selection that fits', async () => {
    mount({ files: files(900_000_000) })
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(notice()).toBeNull()
  })

  /**
   * The whole point of it being a notice. Eviction can free best-effort bytes, the folder route
   * moves finished downloads out, and on Firefox the ask beside it moved the reported quota from
   * 12 GB to 3.97 TB. A disabled confirm would be Ripple deciding all three of those went the
   * wrong way.
   */
  it('does not block the add', async () => {
    const { onConfirm } = mount()
    await expect.poll(() => notice()).not.toBeNull()
    const add = named('Add torrent')!
    expect(add.disabled).toBe(false)
    add.click()
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('offers the ask, and calls back exactly once for it', async () => {
    const { onAskPersist } = mount()
    await expect.poll(() => named('Ask for more room')).not.toBeUndefined()
    named('Ask for more room')!.click()
    expect(onAskPersist).toHaveBeenCalledTimes(1)
  })

  /** Already persistent, so there is nothing left to ask the browser for and no button to press. */
  it('offers no button where there is nothing to ask for', async () => {
    mount({ persist: asking({ persisted: true, permission: 'granted' }) })
    await expect.poll(() => notice()).not.toBeNull()
    expect(named('Ask for more room')).toBeUndefined()
  })

  /** the documented default: a caller with no reading has nothing to compare, so it says nothing */
  it('stays hidden for a caller that has no storage reading yet', async () => {
    mount({ storage: null })
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(notice()).toBeNull()
  })
})

describe('the add dialog for a v2 or hybrid torrent', () => {
  // a .torrent's list leaves out the pad after the film, at index 1, which starts the subtitles on a piece
  const PADDED = [
    { name: 'Film/Film.mkv', size: 300_000, index: 0 },
    { name: 'Film/Film.srt', size: 2_000, index: 2 },
  ]

  const Picking = () => {
    const [choices, setChoices] = useState(() => defaultChoices({ files: PADDED, location: 'browser' }))
    return <AddTorrentDialog name="Film" files={PADDED} choices={choices} onChoices={setChoices} onConfirm={() => {}} onCancel={() => {}}/>
  }

  const count = () => document.querySelector('.count')?.textContent
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('.file input')]

  it('lists, counts and adds up its files, and offers no add once each is unticked', async () => {
    render(<Picking/>, { wrapper: IntlRoot })
    await expect.poll(count).toBe('302 kB of 302 kB, 2 of 2 files')
    expect([...document.querySelectorAll('.file .path')].map((path) => path.textContent)).toEqual(['Film/Film.mkv', 'Film/Film.srt'])
    expect(boxes().map((box) => box.checked)).toEqual([true, true])

    for (const [at, box] of boxes().entries()) {
      box.click()
      await expect.poll(() => boxes()[at]?.checked).toBe(false)
    }
    expect(count()).toBe('0 B of 302 kB, 0 of 2 files')
    expect(named('Add torrent')?.disabled).toBe(true)

    named('Select all')!.click()
    await expect.poll(count).toBe('302 kB of 302 kB, 2 of 2 files')
  })
})

describe('the add dialog for a pack of thousands of files', () => {
  const MANY = files(...Array.from({ length: 5_000 }, () => 1_000))
  const Picking = () => {
    const [choices, setChoices] = useState(() => defaultChoices({ files: MANY, location: 'browser' }))
    return <AddTorrentDialog name="Pack" files={MANY} choices={choices} onChoices={setChoices} onConfirm={() => {}} onCancel={() => {}}/>
  }
  const rows = () => [...document.querySelectorAll<HTMLElement>('.file')]
  const lines = () => [...new Set(rows().map((row) => getComputedStyle(row).borderTopWidth))]

  it('draws those near the view, and the last one can be chosen alone', async () => {
    render(<Picking/>, { wrapper: IntlRoot })
    await expect.poll(() => rows().length).toBeGreaterThan(0)
    expect(rows().length).toBeLessThanOrEqual(400)
    // every row has a line above it but the very first
    expect(getComputedStyle(rows()[0]!).borderTopWidth).toBe('0px')
    named('Select none')!.click()

    const box = document.querySelector<HTMLElement>('.files')!
    await expect.poll(() => { box.scrollTop = box.scrollHeight; return rows().at(-1)?.querySelector('.path')?.textContent }).toBe('file-4999.mkv')
    expect(lines()).toEqual(['1px'])
    rows().at(-1)!.querySelector('input')!.click()
    await expect.poll(() => document.querySelector('.count')?.textContent).toBe('1 kB of 5 MB, 1 of 5000 files')
    expect(rows().length).toBeLessThanOrEqual(400)
  })
})

describe('the add dialog before its file list is there', () => {
  const place = () => {
    const { left, top } = document.querySelector('footer .primary')!.getBoundingClientRect()
    return { left, top }
  }
  const dialog = (list: TorrentFile[], onConfirm = () => {}) => (
    <IntlRoot>
      <AddTorrentDialog
        name="Film" files={list} choices={defaultChoices({ files: list, location: 'browser' })} onChoices={() => {}} onConfirm={onConfirm} onCancel={() => {}}
        onNeverAsk={() => {}}
      />
    </IntlRoot>
  )

  it('adds, and its buttons stay in place as the list comes in', async () => {
    const onConfirm = vi.fn()
    const screen = await render(dialog([], onConfirm))
    await expect.poll(() => named('Add torrent')).toBeDefined()
    const before = place()
    named('Add torrent')!.click()
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(['Select all', 'Select none'].map((name) => named(name)!.disabled)).toEqual([true, true])

    for (const list of [files(GB), files(...Array.from({ length: 30 }, () => GB))]) {
      await screen.rerender(dialog(list, onConfirm))
      expect(document.querySelectorAll('.file')).toHaveLength(list.length)
      expect(place()).toEqual(before)
    }
  })

  it('keeps the list where it is on a phone as it comes in, and whatever is picked', async () => {
    onTestFinished(() => page.viewport(1280, 720))
    await page.viewport(390, 844)
    const list = files(...Array.from({ length: 12 }, () => 129_300_000))
    const Asked = ({ here }: { here: TorrentFile[] }) => {
      const [choices, setChoices] = useState(() => defaultChoices({ files: list, location: 'browser' }))
      return <IntlRoot><AddTorrentDialog name="Film" files={here} choices={choices} onChoices={setChoices} onConfirm={() => {}} onCancel={() => {}}/></IntlRoot>
    }
    const top = () => document.querySelector('.files')!.getBoundingClientRect().top
    const screen = await render(<Asked here={[]}/>)
    const before = top()
    await screen.rerender(<Asked here={list}/>)
    expect([document.querySelector('.count')!.textContent, top()]).toEqual(['1.55 GB of 1.55 GB, 12 of 12 files', before])
    await screen.getByRole('button', { name: 'Select none' }).click()
    await expect.poll(() => [document.querySelector('.count')!.textContent, top()]).toEqual(['0 B of 1.55 GB, 0 of 12 files', before])
  })

  // on a phone the count of files comes in on a line of its own, or two: Add went down by 13 px
  it('keeps them in place in every language and width', async () => {
    onTestFinished(() => page.viewport(1280, 720))
    const moved: string[] = []
    for (const [path, words] of [['English', null] as const, ...Object.entries(CATALOGUES)]) {
      await (words ? showIn(path.replace(/.*\/|\.json/g, ''), words) : showEnglish())
      const screen = await render(dialog([]))
      for (const [width, height] of [[320, 640], [360, 740], [390, 844], [411, 914], [480, 800], [600, 900], [720, 800], [800, 600]] as const) {
        await page.viewport(width, height)
        await screen.rerender(dialog([]))
        const before = place()
        for (const count of [1, 1_200]) {
          await screen.rerender(dialog(files(...Array.from({ length: count }, () => 129_300_000))))
          const { left, top } = place()
          if (left !== before.left || top !== before.top) moved.push(`${path} at ${width}: ${before.left},${before.top} to ${left},${top}`)
        }
      }
      await screen.unmount()
    }
    expect(moved).toEqual([])
  }, 60_000)

  it.each([['the person\'s own add', false, 'Add torrent'], ['one that came from outside', true, 'Cancel']])('gives the first key on %s to the safe answer', async (_, external, answer) => {
    mount({ files: [], external })
    await expect.poll(() => document.activeElement?.textContent).toBe(answer)
  })
})

it('is turned down by a click beside it, as by one above it', async () => {
  const onCancel = vi.fn()
  mount({ onCancel })
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
  await expect.poll(dialog).not.toBeNull()
  const { left, top } = dialog().querySelector('.card')!.getBoundingClientRect()
  await userEvent.click(dialog(), { position: { x: left - 20, y: top + 20 } })
  expect(onCancel).toHaveBeenCalledTimes(1)
})

afterEach(showEnglish)

const TWO = [{ name: 'Big.Buck.Bunny.mkv', size: 4.5 * GB, index: 0 }, { name: 'Extras/Commentary.srt', size: 1_000, index: 1 }]

// every branch of the dialog's text across three shapes
const SHAPES: Record<string, Partial<Props>> = {
  // from another site, nothing picked, a folder to choose and no storage reading
  'sent by a site': {
    external: true, from: 'https://example.org', files: TWO, choices: selectNone(defaultChoices({ files: TWO, location: 'browser' })),
    folderReady: true, storage: null,
  },
  'opened from a link': { external: true, files: [], folderReady: true, folderName: 'Downloads', storage: null },
  // their own add, bigger than the room left, with the step on offer to switch off
  'their own': { files: TWO, choices: defaultChoices({ files: TWO, location: 'browser' }), onNeverAsk: () => {} },
}

/** What the dialog shows in each shape, by name. */
const everyShape = async () => {
  const shown: Record<string, string[]> = {}
  for (const [name, over] of Object.entries(SHAPES)) {
    const screen = await render(
      <AddTorrentDialog
        name="Big Buck Bunny"
        files={[]}
        choices={defaultChoices({ files: [], location: 'browser' })}
        onChoices={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
        storage={{ usedBytes: 8_800_000_000, limitBytes: 10_000_000_000 }}
        persist={asking()}
        onAskPersist={() => {}}
        {...over}
      />,
      { wrapper: IntlRoot },
    )
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull()
    shown[name] = wordsIn(document.querySelector('[role="dialog"]')!)
    await screen.unmount()
  }
  return shown
}

const OPTIONS = ['How it starts', 'Start downloading', 'Download in sequential order', 'Download first and last pieces first', 'Put it first']

describe('the add dialog in English, as it read before its text was translated', () => {
  it('words every shape as it did', async () => {
    expect(await everyShape()).toEqual({
      'sent by a site': [
        'Big Buck Bunny', 'Sent here by https://example.org', 'https://example.org', 'Files', 'Select all', 'Select none',
        '0 B of 4.5 GB, 0 of 2 files', 'Big.Buck.Bunny.mkv', '4.5 GB', 'Extras/Commentary.srt', 'Extras/', '1 kB', 'Choose at least one file.',
        'Where the files go', 'Browser storage', 'Your folder', ...OPTIONS, 'Cancel', 'Add torrent',
      ],
      'opened from a link': [
        'Big Buck Bunny', 'Opened from a link', 'Files', 'Select all', 'Select none', 'Loading the file list...', 'Where the files go', 'Browser storage',
        'Downloads', ...OPTIONS, 'Cancel', 'Add torrent',
      ],
      'their own': [
        'Big Buck Bunny', 'Files', 'Select all', 'Select none', '4.5 GB of 4.5 GB, 2 of 2 files', 'Big.Buck.Bunny.mkv', '4.5 GB',
        'Extras/Commentary.srt', 'Extras/', '1 kB', ...OPTIONS, 'Bigger than the room left', '4.5 GB selected, 1.2 GB free', 'Ask for more room',
        'Don\'t ask again', 'Cancel', 'Add torrent',
      ],
    })
  })
})

describe('the add dialog in German', () => {
  it('words every shape in German, each count in its form', async () => {
    await showIn('de', de, 'de-DE')
    const options = ['Start', 'Download starten', 'Der Reihe nach downloaden', 'Erste und letzte Teile zuerst laden', 'An den Anfang der Warteschlange stellen']
    expect(await everyShape()).toEqual({
      'sent by a site': [
        'Big Buck Bunny', 'Gesendet von https://example.org', 'https://example.org', 'Dateien', 'Alle wählen', 'Keine wählen',
        '0 Byte von 4,5 GB, 0 von 2 Dateien', 'Big.Buck.Bunny.mkv', '4,5 GB', 'Extras/Commentary.srt', 'Extras/', '1 kB', 'Wähle mindestens eine Datei.',
        'Speicherort', 'Browserspeicher', 'Dein Ordner', ...options, 'Abbrechen', 'Torrent hinzufügen',
      ],
      'opened from a link': [
        'Big Buck Bunny', 'Über einen Link geöffnet', 'Dateien', 'Alle wählen', 'Keine wählen', 'Dateiliste wird geladen...', 'Speicherort', 'Browserspeicher',
        'Downloads', ...options, 'Abbrechen', 'Torrent hinzufügen',
      ],
      'their own': [
        'Big Buck Bunny', 'Dateien', 'Alle wählen', 'Keine wählen', '4,5 GB von 4,5 GB, 2 von 2 Dateien', 'Big.Buck.Bunny.mkv', '4,5 GB',
        'Extras/Commentary.srt', 'Extras/', '1 kB', ...options, 'Größer als der freie Platz', '4,5 GB ausgewählt, 1,2 GB frei', 'Mehr Platz anfragen',
        'Nicht erneut nachfragen', 'Abbrechen', 'Torrent hinzufügen',
      ],
    })
  })
})

/** What an element says to somebody reading it: its letters from left to right, as they are drawn. */
const reads = (element: Element) => {
  const letters: { letter: string, left: number }[] = []
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    for (let i = 0; i < node.data.length; i++) {
      const range = document.createRange()
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      const { left, width } = range.getBoundingClientRect()
      if (width) letters.push({ letter: node.data[i]!, left })
    }
  }
  return letters.sort((a, b) => a.left - b.left).map(({ letter }) => letter).join('')
}

/** Letters that turn the reading direction draw a program as `Film.exe.mkv`, and what is saved is the program. */
it.each([
  ['no such letter', 'Film.vkm.exe', 'Film.vkm.exe'],
  ['one that turns the letters after it', 'Film.\u202evkm.exe', 'Film.vkm.exe'],
  ['some that swap two endings, which the engine keeps', 'Film\u2067\u2066.mkv\u2069\u2066.exe', 'Film.mkv.exe'],
])('reads a program as a program, with %s in its name', async (_, name, real) => {
  mount({ files: [{ name: `Pack/${name}`, size: 1, index: 0 }] })
  await expect.poll(() => document.querySelector('.file .path')).not.toBeNull()
  expect(reads(document.querySelector('.file .path')!)).toBe(`Pack/${real}`)
})
