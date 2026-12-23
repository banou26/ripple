import type { PersistState } from '../torrent/storage-permission'

import { useRef, useState } from 'react'
import { useIntl } from 'react-intl'

import { persistControl } from '../torrent/storage-permission'

import { hint } from './hint'

/** Disabled and not hidden where there is nothing to ask for: its label is then the browser's answer. */
export const PersistControl = ({ persist, onAsk }: {
  persist: PersistState
  onAsk: () => void
}) => {
  const intl = useIntl()
  // a ref as well: two clicks in one tick both arrive before React has disabled the button
  const asked = useRef(false)
  const [pressed, setPressed] = useState(false)
  const control = persistControl(persist)

  const ask = () => {
    if (asked.current) return
    asked.current = true
    setPressed(true)
    onAsk()
  }

  return (
    <div className="folder">
      <span>{intl.formatMessage({ id: 'Storage', defaultMessage: 'Storage' })}</span>
      <button
        type="button"
        className={control.on ? 'on' : undefined}
        disabled={!control.actionable || pressed}
        onClick={ask}
        {...hint(control.hint)}
      >
        {control.label}
      </button>
    </div>
  )
}
