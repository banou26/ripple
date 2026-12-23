import type { LibraryEntry } from '../torrent/group-rows'
import type { TorrentGroup } from '../torrent/groups'
import type { ListOrder, OrderKey } from '../torrent/list-order'
import type { DragPayload, DropIndicator, RowDragActions } from './list-drag'

import { useMemo, useRef, useState } from 'react'

import { takeOutOfGroup } from '../torrent/groups'
import { saveListOrder } from '../torrent/list-order'
import { ROW_DRAG_MIME, buildNewGroupTopOrder, canDropInto, computeDropPlace, decodeDrag, encodeDrag, resolveDrop } from './list-drag'

/** The lists as a move finds them: `drawn` are those nobody arranged, and `order` is the saved order with them in it. */
type StartOfMove = { drawn: Partial<ListOrder>, order: ListOrder }

/** What a drop or a step with Alt and an arrow changes, as the page has it now. */
type RowDragContext = {
  entries: LibraryEntry[]
  listOrder: ListOrder
  groups: readonly TorrentGroup[] | undefined
  /** The list is sorted by hand. */
  custom: boolean
  startOfMove: () => StartOfMove
  stepMoveFor: (payload: DragPayload, direction: 'up' | 'down', start?: StartOfMove) => MovedList | null
  arrange: (moved: MovedList, start?: StartOfMove) => void
  expandGroup: (groupId: string) => void
  putIn: (group: TorrentGroup, infoHashes: string[], put: boolean) => void
  moveBetweenGroups: (from: TorrentGroup | undefined, to: TorrentGroup, infoHash: string) => void
  newGroup: (infoHashes: () => string[], afterCreate?: (id: string) => Promise<void> | void) => void
}
type MovedList = { top: OrderKey[] } | { groupId: string, members: string[] }

/** Dragging rows, and moving one by keyboard. The actions stay the same object, so a row that did not change is not drawn again. */
export const useRowDrag = (context: RowDragContext) => {
  const activeDragRef = useRef<{ payload: DragPayload, key: string } | null>(null)
  const [draggingKey, setDraggingKey] = useState<string | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator>(null)
  const dragCtxRef = useRef(context)
  dragCtxRef.current = context

  const dragActions = useMemo<RowDragActions>(() => ({
    onStart: (payload, key, e) => {
      activeDragRef.current = { payload, key }
      setDraggingKey(key)
      setDropIndicator(null)
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(ROW_DRAG_MIME, encodeDrag(payload))
      }
    },
    onEnd: () => {
      activeDragRef.current = null
      setDraggingKey(null)
      setDropIndicator(null)
    },
    onOver: (targetKey, allowInto, e) => {
      const active = activeDragRef.current
      const hasMime = !!e.dataTransfer?.types && [...e.dataTransfer.types].includes(ROW_DRAG_MIME)
      if (!active && !hasMime) return
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      if (active && active.key === targetKey) {
        setDropIndicator((prev) => (prev ? null : prev))
        return
      }
      const canInto = canDropInto(active?.payload ?? null, targetKey, allowInto)
      const place = computeDropPlace(e.clientY, (e.currentTarget as HTMLElement).getBoundingClientRect(), canInto)
      setDropIndicator((prev) => (prev?.targetKey === targetKey && prev.place === place ? prev : { targetKey, place }))
    },
    onLeave: (targetKey) => {
      setDropIndicator((prev) => (prev?.targetKey === targetKey ? null : prev))
    },
    onDrop: (targetKey, allowInto, e) => {
      const payload = decodeDrag(e.dataTransfer?.getData(ROW_DRAG_MIME)) ?? activeDragRef.current?.payload
      if (!payload) return
      e.preventDefault()
      e.stopPropagation()
      activeDragRef.current = null
      setDraggingKey(null)
      setDropIndicator(null)

      const cur = dragCtxRef.current
      const canInto = canDropInto(payload, targetKey, allowInto)
      const place = computeDropPlace(e.clientY, (e.currentTarget as HTMLElement).getBoundingClientRect(), canInto)
      const start = cur.startOfMove()
      const action = resolveDrop({
        payload,
        targetKey,
        place,
        entries: cur.entries,
        groups: cur.groups ?? [],
        listOrder: start.order,
      })
      if (!action) return

      if (action.kind === 'new-group') {
        cur.newGroup(() => [action.targetHash, action.draggedHash], async (id) => {
          if (action.removeFromGroupId) await takeOutOfGroup(action.removeFromGroupId, [action.draggedHash])
          const top = buildNewGroupTopOrder(cur.entries, cur.listOrder.top, action.targetHash, action.draggedHash, id)
          // under another sort the group reads as that sort has it, and nobody arranged it
          const groups = cur.custom ? { [id]: { members: [action.targetHash, action.draggedHash] } } : {}
          await saveListOrder({ ...(top && { top }), groups })
        })
        return
      }
      if (action.kind === 'add-to-group') {
        const targetGroup = cur.groups?.find((g) => g.id === action.groupId)
        if (targetGroup) {
          cur.putIn(targetGroup, [action.infoHash], true)
          cur.expandGroup(action.groupId)
        }
        return
      }
      if (action.kind === 'move-between-groups') {
        const targetGroup = cur.groups?.find((g) => g.id === action.toGroupId)
        if (!targetGroup) return
        const fromGroup = action.fromGroupId ? cur.groups?.find((g) => g.id === action.fromGroupId) : undefined
        if (action.fromGroupId) cur.moveBetweenGroups(fromGroup, targetGroup, action.infoHash)
        else {
          cur.putIn(targetGroup, [action.infoHash], true)
          cur.expandGroup(action.toGroupId)
        }
        if (action.membersOrder) cur.arrange({ groupId: action.toGroupId, members: action.membersOrder }, start)
        return
      }
      if (action.kind === 'reorder-members') {
        cur.arrange(action, start)
        return
      }
      const removedFrom = action.removeFromGroup
      if (removedFrom) {
        const fromGroup = cur.groups?.find((g) => g.id === removedFrom.groupId)
        if (fromGroup) cur.putIn(fromGroup, [removedFrom.infoHash], false)
      }
      cur.arrange(action, start)
    },
    onKeyDown: (payload, e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      const target = e.target
      if (target instanceof Element && target.closest('textarea, select, input:not([type="checkbox"]):not([type="radio"]), [contenteditable], [role="dialog"], [role="menu"]')) return
      const cur = dragCtxRef.current
      const start = cur.startOfMove()
      const step = cur.stepMoveFor(payload, e.key === 'ArrowUp' ? 'up' : 'down', start)
      if (!step) return
      e.preventDefault()
      e.stopPropagation()
      cur.arrange(step, start)
    },
    isDraggingActive: () => activeDragRef.current !== null,
  }), [])

  return { dragActions, draggingKey, dropIndicator }
}
