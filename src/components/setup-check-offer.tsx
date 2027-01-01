import { Activity } from 'lucide-react'
import { useIntl } from 'react-intl'

/** Compact non-blocking first-run strip offering the optional diagnostic dialog. */
export const SetupCheckOffer = ({ onRun, onDismiss }: {
  onRun: () => void
  onDismiss: () => void
}) => {
  const intl = useIntl()
  return (
    <div className="setup-check surface">
      <div className="title">
        <Activity aria-hidden="true"/>
        <strong>{intl.formatMessage({ id: 'System check', defaultMessage: 'System check' })}</strong>
      </div>
      <div className="actions">
        <button type="button" onClick={onRun}>{intl.formatMessage({ id: 'Run check', defaultMessage: 'Run check' })}</button>
        <button type="button" onClick={onDismiss}>{intl.formatMessage({ id: 'Dismiss', defaultMessage: 'Dismiss' })}</button>
      </div>
    </div>
  )
}
