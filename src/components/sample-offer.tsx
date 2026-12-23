import { Film } from 'lucide-react'
import { useRef } from 'react'
import { useIntl } from 'react-intl'

import { getHumanReadableByteString } from '../utils/bytes'

const SINTEL_BYTES = 129_000_000

// not a `.torrent` row: the end-to-end specs count and click rows by that class
export const SampleOffer = ({ onAnswer }: {
  onAnswer: (add: boolean) => void
}) => {
  const intl = useIntl()
  // drops a second press that lands before the row goes
  const answered = useRef(false)

  const answer = (add: boolean) => {
    if (answered.current) return
    answered.current = true
    onAnswer(add)
  }

  return (
    <div className="sample surface">
      <div className="poster placeholder"><Film aria-hidden="true"/></div>
      <div className="content">
        <div className="main">
          <div className="body">
            <div className="title"><strong>{intl.formatMessage({ id: 'Try Ripple with Sintel, a free open movie ({size})', defaultMessage: 'Try Ripple with Sintel, a free open movie ({size})' }, { size: getHumanReadableByteString(SINTEL_BYTES) })}</strong></div>
          </div>
          <div className="side">
            <div className="actions">
              <button type="button" onClick={() => answer(true)}>{intl.formatMessage({ id: 'Add Sintel', defaultMessage: 'Add Sintel' })}</button>
              <button type="button" onClick={() => answer(false)}>{intl.formatMessage({ id: 'No thanks', defaultMessage: 'No thanks' })}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
