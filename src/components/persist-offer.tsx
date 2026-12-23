import type { PersistState } from '../torrent/storage-permission'

import { useRef, useState } from 'react'

import { persistOffer } from '../torrent/storage-permission'

/** Never asks by appearing: on Firefox `persist()` raises a doorhanger, and there is only one to spend. */
export const PersistOffer = ({ persist, onAsk }: {
  persist: PersistState
  onAsk: () => void
}) => {
  // a ref as well: two clicks in one tick both arrive before React has disabled the button
  const asked = useRef(false)
  const [pressed, setPressed] = useState(false)
  const offer = persistOffer(persist)

  const ask = () => {
    if (asked.current) return
    asked.current = true
    setPressed(true)
    onAsk()
  }

  if (offer.kind !== 'ask') return null

  return <button type="button" disabled={pressed} onClick={ask}>{offer.action}</button>
}
