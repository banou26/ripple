import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Files are a .torrent, and `text/uri-list` is a link dragged from another page, as a magnet is. A text selection carries
 * neither. This decides only the highlight: a magnet dragged as bare text still drops.
 */
const droppable = (data: DataTransfer | null): boolean => {
  const types = data?.types
  if (!types) return false
  return [...types].some((t) => t === 'Files' || t === 'text/uri-list')
}

/** A file or a link dragged over the page, which `acceptDrop` takes unless a dialog is `asking`. The magnet field takes its own drop. */
export const usePageDrop = (acceptDrop: (data: DataTransfer | null) => void, asking: boolean) => {
  // dragenter/dragleave fire per element, so a depth counter keeps the overlay from flickering while the drag crosses children
  const [dragging, setDragging] = useState(false)
  // a ref, since the magnet field has to clear it too: it stops the drop, so the window's listener never runs
  const dragDepth = useRef(0)
  // no depth counter for the field: an <input> is void, so its dragenter/dragleave cannot nest
  const [fieldDrag, setFieldDrag] = useState(false)
  const endDrag = useCallback(() => { dragDepth.current = 0; setDragging(false); setFieldDrag(false) }, [])
  useEffect(() => {
    const onDragEnter = (e: DragEvent) => {
      if (asking || !droppable(e.dataTransfer)) return
      if (++dragDepth.current === 1) setDragging(true)
    }
    const onDragLeave = (e: DragEvent) => {
      if (!droppable(e.dataTransfer)) return
      if (--dragDepth.current <= 0) endDrag()
    }
    const onDragOver = (e: DragEvent) => e.preventDefault()
    const onDrop = (e: DragEvent) => {
      e.preventDefault()
      endDrag()
      if (!asking) acceptDrop(e.dataTransfer)
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    // `dragleave` does not fire for a drag cancelled with Escape, dropped on another window or ended outside the viewport
    window.addEventListener('dragend', endDrag)
    window.addEventListener('blur', endDrag)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragend', endDrag)
      window.removeEventListener('blur', endDrag)
      window.removeEventListener('drop', onDrop)
    }
  }, [acceptDrop, endDrag, asking])

  return { dragging, fieldDrag, setFieldDrag, endDrag }
}
