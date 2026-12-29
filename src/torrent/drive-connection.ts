import type { Access, DriveFiles, DriveFilesTag } from '@banou/drive'

import * as packages from '@fkn/lib/packages'

import { DRIVE_PACKAGE } from './constants'

const protocol: DriveFilesTag = 'drive-files@1'
const UPDATE_AFTER = 12 * 60 * 60_000
let checkedAt = 0

const ask = async (drive: DriveFiles, signal: AbortSignal) => {
  const element = document.createElement('div')
  Object.assign(element.style, { position: 'fixed', inset: '0' })
  document.body.appendChild(element)
  try {
    const view = await packages.show(DRIVE_PACKAGE, { element })
    try {
      signal.throwIfAborted()
      signal.addEventListener('abort', view.hide, { once: true })
      return await drive.ask()
    } finally {
      signal.removeEventListener('abort', view.hide)
      view.hide()
    }
  } finally { element.remove() }
}

type Connection = { drive: DriveFiles, access: Access }

const openDrive = async (interactive: boolean, signal: AbortSignal): Promise<Connection | undefined> => {
  if (!interactive && !(await packages.list()).some((pkg) => pkg.uri === DRIVE_PACKAGE)) return
  const open = async (latest: boolean): Promise<Connection> => {
    signal.throwIfAborted()
    if (!await packages.install(DRIVE_PACKAGE, { noConfirm: true, latest, signal })) throw new Error('Drive not installed')
    if (latest) checkedAt = Date.now()
    signal.throwIfAborted()
    const { remote } = await packages.connect<DriveFiles>(DRIVE_PACKAGE, { protocol, signal })
    const access = await remote.access()
    return { drive: remote, access }
  }

  // A pinned package may not know how to read a newer library.
  const latest = !checkedAt || Date.now() - checkedAt >= UPDATE_AFTER
  let result = await open(latest).catch((error: unknown) => {
    if (latest || signal.aborted) throw error
    return undefined
  })
  if (!result || (!latest && result.access.state === 'unavailable')) result = await open(true)
  const { drive, access } = result
  if (!interactive || access.state === 'allowed' || access.state === 'unavailable') return result
  signal.throwIfAborted()
  return { drive, access: await ask(drive, signal) }
}

/** Stop travels over this connection. Disconnecting first leaves Drive to finish the upload after a network outage. */
export const withDrive = async (
  interactive: boolean,
  signal: AbortSignal,
  use: (connection: Connection | undefined) => Promise<void>,
) => {
  signal.throwIfAborted()
  const transport = new AbortController()
  const disconnect = () => transport.abort()
  signal.addEventListener('abort', disconnect, { once: true })
  try {
    const connection = await openDrive(interactive, transport.signal)
    signal.removeEventListener('abort', disconnect)
    signal.throwIfAborted()
    await use(connection)
  } finally {
    signal.removeEventListener('abort', disconnect)
    disconnect()
  }
}
