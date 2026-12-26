import { userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'

const extension = vi.hoisted(() => ({
  events: new EventTarget(),
  readExtensionHandshake: vi.fn(),
  getBackgroundRun: vi.fn(),
  requestBackgroundRun: vi.fn(),
  stopBackgroundRun: vi.fn(),
}))
const framed = vi.hoisted(() => vi.fn(() => false))
vi.mock('@fkn/lib/extension', () => extension)
vi.mock('../../src/utils/framed', () => ({ isFramed: framed }))
const { default: Settings } = await import('../../src/router/settings')

const label = 'Keep downloading and sharing when I close the tab'
const settings = async () => {
  const screen = await render(<IntlRoot><MemoryRouter><Settings/></MemoryRouter></IntlRoot>)
  return screen.getByRole('switch', { name: label })
}

beforeEach(() => {
  framed.mockReturnValue(false)
  extension.readExtensionHandshake.mockReturnValue({ status: 'ok', operations: ['backgroundRun'] })
  extension.getBackgroundRun.mockResolvedValue(false)
  extension.requestBackgroundRun.mockResolvedValue('denied')
  extension.stopBackgroundRun.mockResolvedValue(undefined)
})

afterEach(() => { vi.resetAllMocks() })

it('offers the switch only on a site whose extension announces the operation, even if the extension arrives late', async () => {
  extension.readExtensionHandshake.mockReturnValue({ status: 'ok', operations: null })
  const toggle = await settings()
  await expect.element(toggle).not.toBeInTheDocument()
  expect(extension.getBackgroundRun).not.toHaveBeenCalled()
  extension.readExtensionHandshake.mockReturnValue({ status: 'ok', operations: ['backgroundRun'] })
  extension.events.dispatchEvent(new Event('statuschange'))
  await expect.element(toggle).toBeVisible()
  await expect.element(toggle).not.toBeChecked()
  expect(extension.requestBackgroundRun).not.toHaveBeenCalled()
  expect(extension.stopBackgroundRun).not.toHaveBeenCalled()
})

it('never offers a switch in an ordinary frame', async () => {
  framed.mockReturnValue(true)
  await expect.element(await settings()).not.toBeInTheDocument()
  expect(extension.getBackgroundRun).not.toHaveBeenCalled()
})

it('asks from the press, leaves Not now off and uses the extension to stop a grant', async () => {
  const toggle = await settings()
  await expect.element(toggle).not.toBeChecked()
  await userEvent.click(toggle)
  await expect.element(toggle).toBeEnabled()
  await expect.element(toggle).not.toBeChecked()
  expect(extension.requestBackgroundRun).toHaveBeenCalledOnce()
  const choice = Promise.withResolvers<string>()
  extension.requestBackgroundRun.mockReturnValueOnce(choice.promise)
  await userEvent.click(toggle)
  await expect.element(toggle).toBeDisabled()
  await expect.element(toggle).not.toBeChecked()
  extension.getBackgroundRun.mockResolvedValue(true)
  choice.resolve('granted')
  await expect.element(toggle).toBeChecked()
  extension.getBackgroundRun.mockResolvedValue(false)
  await userEvent.click(toggle)
  expect(extension.stopBackgroundRun).toHaveBeenCalledOnce()
  await expect.element(toggle).not.toBeChecked()
})

it('waits for Allow in Firefox and notices a later stop in the extension', async () => {
  extension.requestBackgroundRun.mockResolvedValue('granted')
  const toggle = await settings()
  await userEvent.click(toggle)
  await expect.element(toggle).toBeEnabled()
  await expect.element(toggle).not.toBeChecked()
  extension.getBackgroundRun.mockResolvedValue(true)
  window.dispatchEvent(new Event('focus'))
  await expect.element(toggle).toBeChecked()
  extension.getBackgroundRun.mockResolvedValue(false)
  window.dispatchEvent(new Event('focus'))
  await expect.element(toggle).not.toBeChecked()
})

it('an old read cannot undo a stop, and a failed call leaves the choice available', async () => {
  extension.getBackgroundRun.mockResolvedValue(true)
  const toggle = await settings()
  await expect.element(toggle).toBeChecked()
  extension.stopBackgroundRun.mockRejectedValueOnce(new Error('gone'))
  await userEvent.click(toggle)
  await expect.element(toggle).toBeEnabled()
  await expect.element(toggle).toBeChecked()
  await expect.poll(() => document.querySelector('[role=alert]')?.textContent).toContain('Try again')
  const stale = Promise.withResolvers<boolean>()
  extension.getBackgroundRun.mockReturnValueOnce(stale.promise)
  window.dispatchEvent(new Event('focus'))
  extension.getBackgroundRun.mockResolvedValue(false)
  await userEvent.click(toggle)
  await expect.element(toggle).not.toBeChecked()
  stale.resolve(true)
  await new Promise(resolve => setTimeout(resolve, 50))
  await expect.element(toggle).not.toBeChecked()
  expect(document.querySelector('[role=alert]')).toBeNull()
})

it('updates after the extension closes its hidden page even without a focus event', async () => {
  const { announceStandby } = await import('../../src/torrent/background')
  extension.getBackgroundRun.mockResolvedValue(true)
  const toggle = await settings()
  await expect.element(toggle).toBeChecked()
  const stop = announceStandby()
  try {
    await expect.poll(() => extension.getBackgroundRun.mock.calls.length).toBeGreaterThan(1)
    extension.getBackgroundRun.mockResolvedValue(false)
  } finally {
    stop()
  }
  await expect.element(toggle).not.toBeChecked()
})

it('hides the switch as soon as the extension is unavailable and never asks on its own', async () => {
  extension.getBackgroundRun.mockResolvedValue(true)
  const toggle = await settings()
  await expect.element(toggle).toBeChecked()
  extension.readExtensionHandshake.mockReturnValue({ status: 'absent' })
  extension.events.dispatchEvent(new Event('statuschange'))
  await expect.element(toggle).not.toBeInTheDocument()
  expect(extension.requestBackgroundRun).not.toHaveBeenCalled()
  expect(extension.stopBackgroundRun).not.toHaveBeenCalled()
})
