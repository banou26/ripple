import { useEffect, useRef, useState, type ReactNode } from 'react'

/** A list up to this long is always drawn whole, so the browser's own search finds every row of it. */
export const BLOCK = 200

const scrollerOf = (el: Element): Element | null => {
  for (let at = el.parentElement; at; at = at.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at
  }
  return null
}

/**
 * The rows of a list of any length, a block of them drawn only while it is near the view. With 20,000 files the dock took
 * 5 s to open and then over 1 s for each report of the engine, two a second (Chrome 151, 2026-12-24).
 */
export const Blocks = <T,>({ items, children }: { items: readonly T[], children: (item: T) => ReactNode }) => {
  const list = useRef<HTMLDivElement>(null)
  // `heights` of the blocks that were drawn: as wrapped rows differ, one that goes leaves exactly its own room
  const [{ near, heights }, setDrawn] = useState({ near: new Set([0]), heights: [] as number[] })
  const blocks = Math.ceil(items.length / BLOCK)

  useEffect(() => {
    if (!list.current || blocks < 2) return
    const all = [...list.current.children]
    const observer = new IntersectionObserver((entries) => {
      const seen = entries.map(({ target, isIntersecting, boundingClientRect }) => ({
        block: all.indexOf(target),
        height: target.childElementCount ? boundingClientRect.height : 0,
        // the focused row stays, or a dialog would lose the focus and Escape with it
        draw: isIntersecting || target.contains(document.activeElement),
      }))
      setDrawn((was) => {
        const now = { near: new Set(was.near), heights: [...was.heights] }
        for (const { block, height, draw } of seen) {
          if (height) now.heights[block] = height
          if (draw) now.near.add(block)
          else now.near.delete(block)
        }
        return now
      })
    }, { root: scrollerOf(list.current), rootMargin: '100% 0px' })
    for (const block of all) observer.observe(block)
    return () => observer.disconnect()
  }, [blocks])

  const rowHeight = heights[0] ? heights[0] / BLOCK : 30
  return (
    <div ref={list}>
      {Array.from({ length: blocks }, (_, block) => {
        const rows = items.slice(block * BLOCK, (block + 1) * BLOCK)
        return blocks < 2 || near.has(block)
          ? <div className="block" key={block}>{rows.map(children)}</div>
          : <div className="block" key={block} style={{ height: heights[block] ?? rows.length * rowHeight }}/>
      })}
    </div>
  )
}
