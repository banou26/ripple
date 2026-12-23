/**
 * One name, so two surfaces never announce the same drop. The share dialog comes first: it is a modal, and everything
 * behind it is inert. The field comes before the page because it takes the drop itself.
 */
export type DropTarget = 'field' | 'share' | 'page' | null

export type DropState = {
  dragging: boolean
  overField: boolean
  shareOpen: boolean
}

export const dropTarget = ({ dragging, overField, shareOpen }: DropState): DropTarget => {
  if (!dragging) return null
  if (shareOpen) return 'share'
  if (overField) return 'field'
  return 'page'
}
