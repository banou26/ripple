import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { prepareWidget, prefersBuiltInPlayer } = vi.hoisted(() => ({
  prepareWidget: vi.fn(),
  prefersBuiltInPlayer: vi.fn(() => false),
}))

vi.mock('@fkn/lib/packages', () => ({ prepareWidget }))
vi.mock('../../src/router/player-choice', () => ({ prefersBuiltInPlayer }))

import { PLAYER_PACKAGE, PLAYER_PROTOCOL, PLAYER_WIDGET, preparePlayerWidget } from '../../src/router/prepare-player'

describe('preparePlayerWidget', () => {
  const originalOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine')

  const setOnline = (online: boolean) => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online })
  }

  beforeEach(() => {
    prepareWidget.mockReset()
    prepareWidget.mockResolvedValue({ version: '0.10.86' })
    prefersBuiltInPlayer.mockReturnValue(false)
    setOnline(true)
  })

  afterEach(() => {
    if (originalOnLine) Object.defineProperty(navigator, 'onLine', originalOnLine)
    else Reflect.deleteProperty(navigator, 'onLine')
  })

  it('prepares the hosted Media Player widget when online and using it', async () => {
    await preparePlayerWidget()
    expect(prepareWidget).toHaveBeenCalledTimes(1)
    expect(prepareWidget).toHaveBeenCalledWith(PLAYER_PACKAGE, { widget: PLAYER_WIDGET, protocol: PLAYER_PROTOCOL })
  })

  it('skips preparing when the built-in player is selected', async () => {
    prefersBuiltInPlayer.mockReturnValue(true)
    await preparePlayerWidget()
    expect(prepareWidget).not.toHaveBeenCalled()
  })

  it('skips preparing while offline', async () => {
    setOnline(false)
    await preparePlayerWidget()
    expect(prepareWidget).not.toHaveBeenCalled()
  })

  it.each(['denied', 'unavailable', 'invalid', 'unsupported'])('ignores %s rejections quietly', async (code) => {
    prepareWidget.mockRejectedValueOnce(Object.assign(new Error(code), { code }))
    await expect(preparePlayerWidget()).resolves.toBeUndefined()
  })
})
