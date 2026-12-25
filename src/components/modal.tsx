import { useCallback, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { css } from '@emotion/react'

import { OVERLAY_BG } from '../theme'
import { useBack } from './use-back'

/*
 * Not `<dialog>.showModal()`: its top layer is above every z-index, so @fkn/lib's broker frame would be covered and
 * inert, and an FKN prompt raised over a modal could not be answered. What showModal does by itself is done here: Esc,
 * the backdrop, the focus trap, the inert page and the focus given back.
 */

/** One below @fkn/lib's frame, at 2147483647, and above everything ripple draws. */
export const MODAL_Z_INDEX = 2147483646

// `margin: auto` rather than `align-items: center`, which cuts a card taller than the window at both ends
const style = css`
  position: fixed;
  inset: 0;
  z-index: ${MODAL_Z_INDEX};
  display: flex;
  padding: 16px;
  box-sizing: border-box;
  overflow-y: auto;
  outline: none;
  background: ${OVERLAY_BG};

  > * {
    margin: auto;
  }
`

// In the player it is rendered in: a player in fullscreen shows nothing outside itself. `z-index: 3` is one above the
// player's own layers. `cursor`, since the player hides the pointer with its controls.
const inlineStyle = css`
  position: absolute;
  z-index: 3;
  padding: 8px;
  cursor: default;
`

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])', 'select:not([disabled])',
  'textarea:not([disabled])', 'iframe:not([tabindex="-1"])', '[tabindex]:not([tabindex="-1"]):not([data-focus-guard])',
].join(',')

const focusable = (root: HTMLElement): HTMLElement[] =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0)

type Layer = { root: HTMLElement, previous: HTMLElement | null }

// `stack` runs bottom to top. `inerted` holds only what this module made inert, so a page's own `inert` stays
const stack: Layer[] = []
const inerted = new Set<HTMLElement>()

/** Leaves the broker's frame alone, so its prompts can be answered. Its title is the only handle @fkn/lib gives. */
const syncInert = () => {
  const top = stack.at(-1)?.root
  if (!top) {
    for (const node of inerted) node.inert = false
    inerted.clear()
    return
  }
  for (const node of [...document.body.children]) {
    if (!(node instanceof HTMLElement)) continue
    if (node.matches('iframe[title="FKN"]')) continue
    const active = node === top || node.contains(top)
    if (active) {
      if (inerted.delete(node)) node.inert = false
    } else if (!node.inert) {
      node.inert = true
      inerted.add(node)
    }
  }
}

export const Modal = ({
  labelledBy, onClose, children, initialFocus, inline = false,
}: {
  labelledBy?: string
  onClose: () => void
  children: React.ReactNode
  /** The safe control, never the destructive one. */
  initialFocus?: React.RefObject<HTMLElement | null>
  /** Draws it over the player it is a child of, with nothing behind it inert and no key or click reaching the player. */
  inline?: boolean
}) => {
  const overlay = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useBack(onClose)

  const trap = useCallback((event: React.KeyboardEvent) => {
    // the player takes its shortcuts from keys that reach the window: Space on a button here would pause it
    if (inline) event.stopPropagation()
    if (event.key === 'Escape') { event.preventDefault(); onCloseRef.current(); return }
    if (event.key !== 'Tab' || !overlay.current) return
    const items = focusable(overlay.current)
    const first = items[0]
    const last = items.at(-1)
    if (!first || !last) { event.preventDefault(); return }
    const active = document.activeElement
    if (event.shiftKey && (active === first || active === overlay.current || !overlay.current.contains(active))) {
      event.preventDefault(); last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault(); first.focus()
    }
  }, [inline])

  useEffect(() => {
    const root = overlay.current
    if (!root) return
    const layer: Layer = { root, previous: document.activeElement as HTMLElement | null }
    if (!inline) {
      stack.push(layer)
      syncInert()
    }
    const target = initialFocus?.current ?? focusable(root)[0]
    // a card taller than its player opens at its first line, not scrolled to the control that has the focus
    target?.focus({ preventScroll: inline })
    // a disabled control takes no focus, which would leave it on the inert page, where Escape and Tab do nothing
    if (!root.contains(document.activeElement)) root.focus({ preventScroll: true })
    return () => {
      if (inline) {
        layer.previous?.focus?.()
        return
      }
      const at = stack.lastIndexOf(layer)
      const wasTop = at === stack.length - 1
      if (at >= 0) {
        // a lower modal closing first hands its return target up, or the one above would restore to a detached node
        const above = stack[at + 1]
        if (above && above.previous && root.contains(above.previous)) above.previous = layer.previous
        stack.splice(at, 1)
      }
      inerted.delete(root)
      syncInert()
      // only when no modal sits above. With its target gone, the focus stays in the modal below
      if (wasTop) {
        layer.previous?.focus?.()
        const top = stack.at(-1)
        if (top && !top.root.contains(document.activeElement)) top.root.focus({ preventScroll: true })
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // a step of the window that takes away the control with the focus leaves it on the page, where Escape closes nothing
  useEffect(() => { if (document.activeElement === document.body) overlay.current?.focus({ preventScroll: true }) })

  const shell = (
    <div
      ref={overlay}
      css={inline ? [style, inlineStyle] : style}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      // a click on its text leaves the focus here rather than on the page, so Escape and Tab are still its own
      tabIndex={-1}
      onKeyDown={trap}
      onClick={(event) => {
        // in the player a click pauses, and a second one toggles fullscreen
        if (inline) event.stopPropagation()
        // not for the second click of a double click, whose first one opened this
        if (event.target === overlay.current && event.detail < 2) onCloseRef.current()
      }}
      onDoubleClick={inline ? (event) => event.stopPropagation() : undefined}
    >
      {children}
    </div>
  )
  // to the body: an ancestor with a transform, a filter or an opacity would hold the z-index and `position: fixed`
  return inline ? shell : createPortal(shell, document.body)
}

export default Modal
