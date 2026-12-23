import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'

import { BLOCK, Blocks } from '../../src/components/blocks'

// A torrent can hold tens of thousands of files. Drawn whole, its list froze the page, as every report of the engine draws
// it again.

const drawn = () => [...document.querySelectorAll<HTMLElement>('.one')]
const rowOf = (item: number) => document.querySelector<HTMLElement>(`[data-item="${item}"]`)
const scroller = () => document.querySelector<HTMLElement>('.scroller')!
const items = (count: number) => Array.from({ length: count }, (_, i) => i)
/** Two frames: the observer answers in one, and React draws in the next. */
const settled = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50))))

const List = ({ count, height = () => 20 }: { count: number, height?: (item: number) => number }) => (
  <div className="scroller" style={{ height: 300, overflowY: 'auto' }}>
    <Blocks items={items(count)}>
      {(item) => <button className="one" data-item={item} key={item} style={{ display: 'block', height: height(item), width: 100, padding: 0, border: 0 }}>{item}</button>}
    </Blocks>
  </div>
)

afterEach(() => { document.body.innerHTML = '' })

describe('a long list', () => {
  it('draws the rows near the view and keeps room for the others', async () => {
    render(<List count={20_000}/>)
    await expect.poll(() => scroller()?.scrollHeight).toBe(20_000 * 20)
    expect(drawn().length).toBeLessThanOrEqual(2 * BLOCK)
    expect(rowOf(0)).not.toBeNull()

    scroller().scrollTop = 10_000 * 20
    await expect.poll(() => rowOf(10_000)?.getBoundingClientRect().top).toBe(scroller().getBoundingClientRect().top)
    await expect.poll(() => rowOf(0)).toBeNull()
    expect(drawn().length).toBeLessThanOrEqual(3 * BLOCK)

    scroller().scrollTop = scroller().scrollHeight
    await expect.poll(() => rowOf(19_999)?.getBoundingClientRect().bottom).toBe(scroller().getBoundingClientRect().bottom)
    expect(scroller().scrollHeight).toBe(20_000 * 20)
  })

  it('has the rows ready before they come into view', async () => {
    render(<List count={1_000}/>)
    await expect.poll(() => scroller()?.scrollHeight).toBe(1_000 * 20)
    // the second block begins just below the view
    scroller().scrollTop = BLOCK * 20 - 310
    await settled()
    expect(rowOf(BLOCK)).not.toBeNull()
    expect(rowOf(BLOCK)!.getBoundingClientRect().top).toBeGreaterThan(scroller().getBoundingClientRect().bottom)
  })

  it('does not move under a reader when higher rows above them go', async () => {
    // names that wrap, in the second block only
    render(<List count={2_000} height={(item) => (Math.floor(item / BLOCK) === 1 ? 53 : 20)}/>)
    await expect.poll(() => rowOf(0)).not.toBeNull()
    // no help from the browser, as Safari gives none
    scroller().style.overflowAnchor = 'none'
    const top = (item: number) => rowOf(item)!.getBoundingClientRect().top - scroller().getBoundingClientRect().top
    for (const [here, next] of [[BLOCK - 1, BLOCK], [2 * BLOCK - 1, 2 * BLOCK], [2 * BLOCK + 40, 2 * BLOCK + 41]] as const) {
      scroller().scrollTop += top(here)
      await expect.poll(() => rowOf(next)).not.toBeNull()
    }
    expect(top(2 * BLOCK + 40)).toBe(0)
    await expect.poll(() => rowOf(BLOCK)).toBeNull()
    expect(top(2 * BLOCK + 40)).toBe(0)
  })

  it('keeps the row that has the focus, as a dialog without it hears no Escape', async () => {
    render(<List count={2_000}/>)
    await expect.poll(() => scroller()?.scrollHeight).toBe(2_000 * 20)
    rowOf(3)!.focus()
    scroller().scrollTop = 1_500 * 20
    await expect.poll(() => rowOf(1_500)).not.toBeNull()
    await settled()
    expect(document.activeElement).toBe(rowOf(3))
  })

  it('draws nothing while it is folded away, and only what is near once it is opened', async () => {
    render(<details><summary>Files</summary><List count={5_000}/></details>)
    await expect.poll(() => document.querySelector('details')).not.toBeNull()
    await expect.poll(() => drawn().length).toBe(0)
    document.querySelector('details')!.open = true
    await expect.poll(() => rowOf(0)).not.toBeNull()
    await settled()
    expect(drawn().length).toBeLessThanOrEqual(2 * BLOCK)
  })

  it('follows a list that grows or shrinks', async () => {
    let set: (count: number) => void = () => {}
    const Changing = () => {
      const [count, setCount] = useState(0)
      set = setCount
      return <List count={count}/>
    }
    render(<Changing/>)
    await expect.poll(() => scroller()).not.toBeNull()
    set(3_000)
    await expect.poll(() => scroller().scrollHeight).toBe(3_000 * 20)
    scroller().scrollTop = 2_900 * 20
    await expect.poll(() => rowOf(2_900)).not.toBeNull()
    set(250)
    await expect.poll(() => rowOf(249)).not.toBeNull()
    expect(scroller().scrollHeight).toBe(250 * 20)
    // as the question for the next torrent does, which is drawn in the place of this one
    set(3_000)
    scroller().scrollTop = 2_900 * 20
    await expect.poll(() => rowOf(2_900)).not.toBeNull()
    await expect.poll(() => rowOf(0)).toBeNull()
    set(5)
    await expect.poll(() => drawn().length).toBe(5)
  })
})

it('a list of up to 200 rows is always drawn whole, so that the browser finds every row of it', async () => {
  render(<List count={BLOCK}/>)
  await expect.poll(() => drawn().length).toBe(BLOCK)
  scroller().scrollTop = scroller().scrollHeight
  await settled()
  expect(drawn().length).toBe(BLOCK)
})
