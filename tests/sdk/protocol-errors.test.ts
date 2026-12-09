import { describe, expect, it } from 'vitest'

import {
  CLIENT_PROTOCOL_VERSION,
  isRippleError,
  negotiate,
  rippleError,
} from '../../src/sdk'

describe('protocol negotiation and typed errors', () => {
  it('negotiates compatible host levels across newer, matching, and older hosts', () => {
    expect(negotiate({ protocol: CLIENT_PROTOCOL_VERSION, min: 1 })).toEqual({
      usable: true,
      level: CLIENT_PROTOCOL_VERSION,
    })
    expect(negotiate({ protocol: CLIENT_PROTOCOL_VERSION + 3, min: 1 })).toEqual({
      usable: true,
      level: CLIENT_PROTOCOL_VERSION,
    })
    expect(negotiate({ protocol: CLIENT_PROTOCOL_VERSION + 2, min: CLIENT_PROTOCOL_VERSION })).toEqual({
      usable: true,
      level: CLIENT_PROTOCOL_VERSION,
    })
    expect(negotiate({ protocol: CLIENT_PROTOCOL_VERSION + 2, min: CLIENT_PROTOCOL_VERSION + 1 })).toEqual({
      usable: false,
      reason: 'outdated',
    })
  })

  it('constructs and narrows RippleError values', () => {
    const err = rippleError('storage-full', 'out of space')
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe('out of space')
    expect(err.code).toBe('storage-full')
    expect(isRippleError(err)).toBe(true)

    expect(isRippleError(new Error('plain'))).toBe(false)
    expect(isRippleError(Object.assign(new Error('nope'), { code: 'ENOENT' }))).toBe(false)
    expect(isRippleError({ code: 'invalid' })).toBe(false)
    expect(isRippleError(null)).toBe(false)
  })
})
