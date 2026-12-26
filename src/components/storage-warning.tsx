import type { PersistState } from '../torrent/storage-permission'
import type { StorageRelief } from '../torrent/storage-relief'
import type { StorageUsage } from '../torrent/use-storage-usage'

import { useIntl } from 'react-intl'

import { reliefOffer } from '../torrent/storage-relief'
import { getHumanReadableByteString } from '../utils/bytes'

import { PersistOffer } from './persist-offer'

// `role=status` and not `alert`: the browser's budget drifts by itself, so this can come and go with nobody acting
export const StorageWarning = ({ storage, relief, onAct, persist, onAskPersist }: {
  /** None where the browser refuses a write that its own figures have room for, as Chromium does on a full disk. */
  storage: StorageUsage | null
  relief: StorageRelief
  onAct: () => void
  persist: PersistState
  onAskPersist: () => void
}) => {
  const intl = useIntl()
  const offer = reliefOffer(relief)
  return (
    <div className="storage-warning surface" role="status">
      <strong>{intl.formatMessage({ id: 'Running out of room', defaultMessage: 'Running out of room' })}</strong>
      {storage && (
        <span>
          {intl.formatMessage({ id: '{used} of {limit} used', defaultMessage: '{used} of {limit} used' }, { used: getHumanReadableByteString(storage.usedBytes, true), limit: getHumanReadableByteString(storage.limitBytes, true) })}
        </span>
      )}
      {/* first: on Firefox it raises the limit itself (12 GB to 3.97 TB on an 8.03 TB device), while Chromium refuses it
          without asking anyone */}
      <PersistOffer persist={persist} onAsk={onAskPersist}/>
      {offer.detail && <span>{offer.detail}</span>}
      {offer.action && <button type="button" onClick={onAct}>{offer.action}</button>}
    </div>
  )
}
