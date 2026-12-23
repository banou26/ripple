import type { OptionGroup, OptionItem } from '../torrent/torrent-options'
import type { ReactNode, RefObject } from 'react'
import type { IntlShape } from 'react-intl'

import { css } from '@emotion/react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useIntl } from 'react-intl'

import {
  BORDER, BORDER_STRONG, CONTROL_HOVER_BG, DANGER, ELEVATED_BG, FOCUS_RING, TEXT, TEXT_MUTED,
} from '../theme'
import { useBack } from './use-back'

export type MenuPosition = { x: number, y: number }

/**
 * A pointer menu flips at an edge, since clamped it would slide under the cursor, and closes when anything scrolls. A
 * menu under a control lines up with it, flips across it, slides to stay on screen and follows it.
 */
export type MenuPlacement =
  | { kind: 'pointer', at: MenuPosition }
  // a ref and not a rect: the broker's docked header moves the page down (a margin on <html>) and fires no event
  | { kind: 'under', of: RefObject<HTMLElement | null>, align?: 'start' | 'end' }

const MARGIN = 8
const GAP = 6

/** Null when the control has gone. */
export const place = (placement: MenuPlacement, box: { width: number, height: number }): MenuPosition | null => {
  const vw = window.innerWidth
  const vh = window.innerHeight
  // a right to left page mirrors both: a pointer menu opens towards the left, and a control's start is its right
  const rtl = document.dir === 'rtl'
  if (placement.kind === 'pointer') {
    const { at } = placement
    const right = at.x + box.width + MARGIN <= vw
    const left = at.x - box.width >= MARGIN
    return {
      x: (rtl ? left || !right : !right) ? Math.max(MARGIN, at.x - box.width) : at.x,
      y: at.y + box.height + MARGIN > vh ? Math.max(MARGIN, at.y - box.height) : at.y,
    }
  }
  const anchor = placement.of.current?.getBoundingClientRect()
  if (!anchor) return null
  const wanted = (placement.align === 'start') !== rtl ? anchor.left : anchor.right - box.width
  const x = Math.min(Math.max(MARGIN, wanted), Math.max(MARGIN, vw - box.width - MARGIN))
  const below = anchor.bottom + GAP
  const above = anchor.top - GAP - box.height
  const y = below + box.height + MARGIN > vh && above >= MARGIN ? above : below
  return { x, y }
}

// `:disabled` is an opacity: the tick sets a colour of its own, so a disabled text colour would leave it fully lit
export const menuStyle = css`
  position: fixed;
  z-index: 2000;
  min-width: 240px;
  max-width: 320px;
  max-height: min(70dvh, 560px);
  overflow-y: auto;
  padding: 6px;
  border-radius: 8px;
  border: 1px solid ${BORDER_STRONG};
  background: ${ELEVATED_BG};
  color: ${TEXT};

  .group + .group {
    margin-top: 4px;
    padding-top: 4px;
    border-top: 1px solid ${BORDER};
  }

  .group > label {
    display: block;
    padding: 6px 10px 4px;
    font-size: 0.65rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: ${TEXT_MUTED};
  }

  &:focus {
    outline: none;
  }

  button {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    border: none;
    border-radius: 4px;
    background: none;
    color: ${TEXT};
    padding: 7px 10px;
    font-size: 0.82rem;
    text-align: start;

    &:hover:not(:disabled),
    &:focus-visible {
      background: ${CONTROL_HOVER_BG};
      outline: none;
    }

    &:focus-visible {
      box-shadow: inset 0 0 0 2px ${FOCUS_RING};
    }

    &:disabled {
      opacity: 0.45;
      cursor: default;
    }

    &.danger:not(:disabled) {
      color: ${DANGER};
    }

    .tick {
      flex: none;
      width: 14px;
      text-align: center;
      color: ${TEXT};
    }

    .text {
      flex: 1;
      min-width: 0;
    }
  }
`

const TICK = { radio: '●', check: '✓' }

const Tick = ({ on, radio }: { on: boolean, radio?: boolean }) => (
  <span className="tick" aria-hidden="true">{on ? TICK[radio ? 'radio' : 'check'] : ''}</span>
)

const itemLabel = (item: OptionItem, intl: IntlShape) => (item.disabled
  ? intl.formatMessage({ id: '{label}. {reason}', defaultMessage: '{label}. {reason}' }, { label: item.label, reason: item.disabled })
  : item.hint)

export const MenuItems = ({
  groups, onChose,
}: {
  groups: OptionGroup[]
  onChose: () => void
}) => {
  const intl = useIntl()
  return (
    <>
      {groups.map((group) => (
        <div className="group" key={group.id} role="group" aria-label={group.label}>
          <label dir={group.typed ? 'auto' : undefined}>{group.label}</label>
          {group.items.map((item) => {
            // `key` is not in here: React warns about one that arrives by spread
            const common = {
              type: 'button' as const,
              disabled: !!item.disabled,
              title: itemLabel(item, intl),
              tabIndex: -1,
            }
            if (item.kind === 'toggle') {
              return (
                <button
                  key={item.id}
                  {...common}
                  role="menuitemcheckbox"
                  aria-checked={item.checked}
                  onClick={() => { item.apply(!item.checked); onChose() }}
                >
                  <Tick on={item.checked}/>
                  <span className="text" dir={item.typed ? 'auto' : undefined}>{item.label}</span>
                </button>
              )
            }
            if (item.kind === 'radio') {
              return (
                <button
                  key={item.id}
                  {...common}
                  role="menuitemradio"
                  aria-checked={item.selected}
                  onClick={() => { item.apply(); onChose() }}
                >
                  <Tick on={item.selected} radio/>
                  <span className="text">{item.label}</span>
                </button>
              )
            }
            return (
              <button
                key={item.id}
                {...common}
                role="menuitem"
                className={item.danger ? 'danger' : undefined}
                onClick={() => { item.run(); onChose() }}
              >
                <Tick on={false}/>
                <span className="text" dir={item.typed ? 'auto' : undefined}>{item.label}</span>
              </button>
            )
          })}
        </div>
      ))}
    </>
  )
}

export const MenuSurface = ({
  placement, label, onClose, children,
}: {
  placement: MenuPlacement
  label: string
  onClose: () => void
  children: ReactNode
}) => {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<MenuPosition>(
    // a control's menu is placed before paint, by the layout effect below
    placement.kind === 'pointer' ? placement.at : { x: -9999, y: -9999 },
  )

  // Written during render: the layout effect that reads it runs before passive ones, so a mirror kept by an effect would
  // place a moved menu at its previous anchor.
  const placementRef = useRef(placement)
  placementRef.current = placement
  // a mounted surface never changes kind, so this can be read inside listeners attached once
  const pinned = useRef(placement.kind === 'pointer').current

  const reposition = useCallback(() => {
    const el = ref.current
    if (!el) return
    const next = place(placementRef.current, el.getBoundingClientRect())
    if (next) setPos(next)
  }, [])

  useLayoutEffect(
    reposition,
    // the numbers and not the object, which the page makes anew twice a second
    [reposition, placement.kind === 'pointer' ? placement.at.x : 0, placement.kind === 'pointer' ? placement.at.y : 0],
  )

  // The broker's docked header fires no event, but it shortens <html>, and <body> is 100% of that, so its size tells. A
  // window resize changes it too.
  useEffect(() => {
    if (pinned) return
    const observer = new ResizeObserver(() => reposition())
    observer.observe(document.body)
    return () => observer.disconnect()
  }, [pinned, reposition])

  // Once, on mount: the page re-renders twice a second with a new `onClose`, and an effect that lists it would take the
  // focus back each time. The container and not the first row, which would read as chosen. preventScroll, since a scroll
  // reaches the handler below and closes the menu. The cleanup leaves the focus alone where the opener has gone (the
  // account's tag, once disconnected) or something else took it.
  useEffect(() => {
    const el = ref.current
    const opener = document.activeElement
    el?.focus({ preventScroll: true })
    return () => {
      const active = document.activeElement
      if (active !== document.body && !el?.contains(active)) return
      if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [])

  const onCloseRef = useRef(onClose)
  useEffect(() => { onCloseRef.current = onClose })
  useBack(onClose)

  useEffect(() => {
    const onClose = () => onCloseRef.current()
    const enabled = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])]
      .filter((el) => !el.matches(':disabled, [aria-disabled="true"]'))

    const focusItem = (el: HTMLElement | undefined) => {
      if (!el) return
      el.focus({ preventScroll: true })
      el.scrollIntoView({ block: 'nearest' })
    }

    const onKey = (e: KeyboardEvent) => {
      const list = enabled()
      const here = list.indexOf(document.activeElement as HTMLElement)
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return }
      if (e.key === 'Tab') { onClose(); return }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        if (!list.length) return
        // -1: the container has the focus, and the arithmetic below would send Up to the second to last row
        if (here < 0) { focusItem(e.key === 'ArrowDown' ? list[0] : list[list.length - 1]); return }
        const step = e.key === 'ArrowDown' ? 1 : -1
        focusItem(list[(here + step + list.length) % list.length])
        return
      }
      if (e.key === 'Home') { e.preventDefault(); e.stopPropagation(); focusItem(list[0]); return }
      if (e.key === 'End') { e.preventDefault(); e.stopPropagation(); focusItem(list[list.length - 1]); return }
      // a row can be an anchor, which takes Enter only
      if (e.key === ' ') {
        const el = document.activeElement
        if (el instanceof HTMLElement && ref.current?.contains(el) && el.matches('[role^="menuitem"]')) {
          e.preventDefault()
          e.stopPropagation()
          el.click()
          return
        }
      }
      // keep keys pressed inside an open menu from reaching window-level shortcuts such as the player's
      if ((e.target instanceof Node && ref.current?.contains(e.target)) || ref.current?.contains(document.activeElement)) {
        e.stopPropagation()
      }
    }

    const onPress = (e: PointerEvent) => {
      // a finger's press counts once it is lifted: the swipe that is Android's Back begins on the page too, and Back would then
      // find the menu gone and leave
      if (e.type === 'pointerdown' && e.pointerType === 'touch') return
      const target = e.target as Node
      if (ref.current?.contains(target)) return
      // the control's own press is not outside: closed here, the click that follows would open the menu again
      const placement = placementRef.current
      if (placement.kind === 'under' && placement.of.current?.contains(target)) return
      onClose()
    }
    // on the capture phase, since a scroll inside a panel does not bubble
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return
      onClose()
    }

    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPress, true)
    document.addEventListener('click', onPress, true)
    if (pinned) {
      window.addEventListener('scroll', onScroll, true)
      window.addEventListener('resize', onScroll)
    }
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPress, true)
      document.removeEventListener('click', onPress, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [pinned])

  return (
    <div
      css={menuStyle}
      ref={ref}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      style={{ left: pos.x, top: pos.y }}
      // a right click inside must not open a second menu over this one
      onContextMenu={pinned ? (e) => e.preventDefault() : undefined}
    >
      {children}
    </div>
  )
}

export const ContextMenu = ({
  groups, at, label, onClose,
}: {
  groups: OptionGroup[]
  at: MenuPosition
  label: string
  onClose: () => void
}) => (
  <MenuSurface placement={{ kind: 'pointer', at }} label={label} onClose={onClose}>
    <MenuItems groups={groups} onChose={onClose}/>
  </MenuSurface>
)
