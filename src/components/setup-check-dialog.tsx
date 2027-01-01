import type { CheckTone, SpeedCheckResult } from '../torrent/setup-check'

import { css } from '@emotion/react'
import { connect } from '@fkn/lib'
import { useEffect, useState } from 'react'
import { useIntl } from 'react-intl'

import { Modal } from './modal'
import { evaluateInboundCheck, evaluateStorageCheck, measureConnectionSpeed } from '../torrent/setup-check'
import { persistControl } from '../torrent/storage-permission'
import { useAccount } from '../torrent/use-account'
import { useFolder } from '../torrent/use-folder'
import { usePersistentStorage } from '../torrent/use-persistent-storage'
import { useEngineTransport, useReachability } from '../torrent/use-reachability'
import { useStorageUsage } from '../torrent/use-storage-usage'
import { vpnOn } from '../torrent/vpn-setting'
import { getHumanReadableByteString, getHumanReadableSpeed } from '../utils/bytes'
import {
  BORDER,
  BORDER_STRONG,
  CONTROL_BG,
  CONTROL_HOVER_BG,
  DANGER,
  EMPHASIS,
  EMPHASIS_HOVER,
  FOCUS_RING,
  OK,
  SUNKEN_BG,
  SURFACE_BG,
  TEXT,
  TEXT_MUTED,
  TEXT_ON_LIGHT,
  WARN,
} from '../theme'

const style = css`
  color: ${TEXT};
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  max-width: 480px;
  width: 100%;

  .card {
    box-sizing: border-box;
    width: 100%;
    padding: 20px;
    border-radius: 8px;
    background: ${SURFACE_BG};
    border: 1px solid ${BORDER_STRONG};
  }

  h2 {
    margin: 0 0 14px;
    font-size: 1.05rem;
    font-weight: 700;
  }

  .rows {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid ${BORDER};
    background: ${SUNKEN_BG};
  }

  .line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 4px 12px;
  }

  .label {
    font-size: 0.85rem;
    font-weight: 700;
    color: ${TEXT_MUTED};
  }

  .value {
    font-size: 0.85rem;
    font-weight: 600;
    color: ${TEXT};
    overflow-wrap: anywhere;

    &.ok { color: ${OK}; }
    &.warn { color: ${WARN}; }
    &.error { color: ${DANGER}; }
    &.pending, &.muted { color: ${TEXT_MUTED}; }
  }

  .meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
    font-size: 0.8rem;
    color: ${TEXT_MUTED};
  }

  button {
    font-family: inherit;
    font-size: 0.82rem;
    font-weight: 600;
    padding: 6px 12px;
    border-radius: 6px;
    cursor: pointer;
    border: 1px solid ${BORDER};
    background: ${CONTROL_BG};
    color: ${TEXT};
    transition: background 120ms ease, border-color 120ms ease;

    &:hover:not(:disabled) {
      background: ${CONTROL_HOVER_BG};
      border-color: ${BORDER_STRONG};
    }

    &:disabled {
      opacity: 0.5;
      cursor: default;
    }

    &:focus-visible {
      outline: 2px solid ${FOCUS_RING};
      outline-offset: 2px;
    }
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 18px;

    button {
      font-size: 0.85rem;
      padding: 8px 14px;
    }

    button.primary {
      background: ${EMPHASIS};
      border-color: ${EMPHASIS};
      color: ${TEXT_ON_LIGHT};

      &:hover:not(:disabled) {
        background: ${EMPHASIS_HOVER};
        border-color: ${EMPHASIS_HOVER};
        color: ${TEXT_ON_LIGHT};
      }
    }
  }

  @media (max-width: 480px) {
    .actions {
      flex-direction: column-reverse;

      button {
        width: 100%;
      }
    }
  }
`

const INBOUND_SETTLE_MS = 10_000

const speedTone = (res: SpeedCheckResult): CheckTone => {
  if (res.status === 'ok') return 'ok'
  if (res.status === 'checking') return 'pending'
  return 'warn'
}

export const SetupCheckDialog = ({ onClose, storageUnavailable = false }: {
  onClose: () => void
  storageUnavailable?: boolean
}) => {
  const intl = useIntl()
  const [runId, setRunId] = useState(0)
  const [settledRun, setSettledRun] = useState(-1)
  const [speedState, setSpeedState] = useState<{ key: string, result: SpeedCheckResult }>({ key: '', result: { status: 'checking' } })
  const persistence = usePersistentStorage()
  const folder = useFolder()
  const storage = useStorageUsage(`${persistence.refreshKey}:${runId}`)
  const reachable = useReachability()
  const transport = useEngineTransport()
  const account = useAccount()
  const effectiveTransport = transport ?? (vpnOn() ? 'relay' : 'direct')
  const speedKey = `${runId}:${effectiveTransport}`
  const settled = settledRun === runId
  const speed: SpeedCheckResult = speedState.key === speedKey ? speedState.result : { status: 'checking' }

  useEffect(() => {
    const timer = window.setTimeout(() => setSettledRun(runId), INBOUND_SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [runId])

  useEffect(() => {
    const controller = new AbortController()
    void measureConnectionSpeed({ transport: effectiveTransport, signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setSpeedState({ key: speedKey, result })
      })
      .catch(() => {})
    return () => controller.abort()
  }, [speedKey, effectiveTransport])

  const storageRes = evaluateStorageCheck({
    storageUnavailable,
    storage,
    persist: persistence,
    folderSupported: folder.supported,
    folderName: folder.folder?.name,
    folderPermitted: folder.permitted,
  })
  const inboundRes = evaluateInboundCheck({ reachable, transport, account, settled })
  const persistCtrl = persistControl(persistence)

  const checkingLabel = intl.formatMessage({ id: 'Checking…', defaultMessage: 'Checking…' })
  const unavailableLabel = intl.formatMessage({ id: 'Unavailable', defaultMessage: 'Unavailable' })

  const storageText =
    storageRes.kind === 'unavailable' ? unavailableLabel
      : storageRes.kind === 'checking' ? checkingLabel
        : intl.formatMessage(
          { id: '{free} free ({used} / {total})', defaultMessage: '{free} free ({used} / {total})' },
          {
            free: getHumanReadableByteString(storageRes.freeBytes ?? 0, true),
            used: getHumanReadableByteString(storageRes.usedBytes ?? 0, true),
            total: getHumanReadableByteString(storageRes.limitBytes ?? 0, true),
          },
        )

  const inboundText =
    inboundRes.kind === 'vpn-off' ? intl.formatMessage({ id: 'VPN off', defaultMessage: 'VPN off' })
      : inboundRes.kind === 'checking' ? checkingLabel
        : inboundRes.kind === 'no-response' ? intl.formatMessage({ id: 'No response', defaultMessage: 'No response' })
          : inboundRes.kind === 'failed' ? intl.formatMessage({ id: 'Failed', defaultMessage: 'Failed' })
            : inboundRes.kind === 'unreachable' ? intl.formatMessage({ id: 'Unreachable', defaultMessage: 'Unreachable' })
              : inboundRes.kind === 'reconnecting' ? intl.formatMessage({ id: ':{port} · reconnecting', defaultMessage: ':{port} · reconnecting' }, { port: inboundRes.port ?? 0 })
                : inboundRes.kind === 'closed' ? intl.formatMessage({ id: ':{port} · closed', defaultMessage: ':{port} · closed' }, { port: inboundRes.port ?? 0 })
                  : inboundRes.kind === 'udp-auth' ? intl.formatMessage({ id: ':{port} · UDP only', defaultMessage: ':{port} · UDP only' }, { port: inboundRes.port ?? 0 })
                    : inboundRes.kind === 'tcp-udp' ? intl.formatMessage({ id: ':{port} · TCP + UDP', defaultMessage: ':{port} · TCP + UDP' }, { port: inboundRes.port ?? 0 })
                      : intl.formatMessage({ id: ':{port} · UDP', defaultMessage: ':{port} · UDP' }, { port: inboundRes.port ?? 0 })

  const speedText =
    speed.status === 'ok'
      ? intl.formatMessage(
        { id: '{speed} · {ms} ms', defaultMessage: '{speed} · {ms} ms' },
        { speed: getHumanReadableSpeed(speed.bytesPerSecond), ms: speed.latencyMs },
      )
      : speed.status === 'checking' ? checkingLabel
        : speed.status === 'offline' ? intl.formatMessage({ id: 'Offline', defaultMessage: 'Offline' })
          : unavailableLabel

  const canAskPersist = !storageUnavailable && persistCtrl.actionable
  const canPickFolder = !storageUnavailable && folder.supported && !folder.folder
  const canAllowFolder = !storageUnavailable && folder.supported && !!folder.folder && !folder.permitted

  return (
    <Modal labelledBy="setup-check-title" onClose={onClose}>
      <div css={style}>
        <div className="card">
          <h2 id="setup-check-title">{intl.formatMessage({ id: 'System check', defaultMessage: 'System check' })}</h2>
          <div className="rows">
            <div className="row">
              <div className="line">
                <span className="label">{intl.formatMessage({ id: 'Storage', defaultMessage: 'Storage' })}</span>
                <span className={`value ${storageRes.tone}`}>{storageText}</span>
              </div>
              {(storageRes.persisted || storageRes.folderName || canAskPersist || canPickFolder || canAllowFolder) && (
                <div className="meta">
                  {storageRes.persisted && <span>{intl.formatMessage({ id: 'Persistent', defaultMessage: 'Persistent' })}</span>}
                  {storageRes.folderName && <span dir="auto">{storageRes.folderName}</span>}
                  {canAskPersist && (
                    <button type="button" onClick={() => void persistence.request()}>
                      {intl.formatMessage({ id: 'Ask for more room', defaultMessage: 'Ask for more room' })}
                    </button>
                  )}
                  {canPickFolder && (
                    <button type="button" onClick={() => void folder.pick()}>
                      {intl.formatMessage({ id: 'Choose folder', defaultMessage: 'Choose folder' })}
                    </button>
                  )}
                  {canAllowFolder && folder.folder && (
                    <button type="button" onClick={() => void folder.allow()}>
                      {intl.formatMessage({ id: 'Allow {name}', defaultMessage: 'Allow {name}' }, { name: folder.folder.name })}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="row">
              <div className="line">
                <span className="label">{intl.formatMessage({ id: 'Inbound port', defaultMessage: 'Inbound port' })}</span>
                <span className={`value ${inboundRes.tone}`} dir="ltr">{inboundText}</span>
              </div>
              {inboundRes.needsAccount && (
                <div className="meta">
                  <button type="button" onClick={() => { connect().catch(() => {}) }}>
                    {intl.formatMessage({ id: 'Sign in to FKN', defaultMessage: 'Sign in to FKN' })}
                  </button>
                </div>
              )}
            </div>

            <div className="row">
              <div className="line">
                <span className="label">{intl.formatMessage({ id: 'Connection speed', defaultMessage: 'Connection speed' })}</span>
                <span className={`value ${speedTone(speed)}`}>{speedText}</span>
              </div>
            </div>
          </div>

          <div className="actions">
            <button type="button" disabled={speed.status === 'checking'} onClick={() => setRunId((n) => n + 1)}>
              {intl.formatMessage({ id: 'Run again', defaultMessage: 'Run again' })}
            </button>
            <button type="button" className="primary" onClick={onClose}>
              {intl.formatMessage({ id: 'Close', defaultMessage: 'Close' })}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

export default SetupCheckDialog
