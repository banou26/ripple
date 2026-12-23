import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CHROMIUM_OFFLINE, FIREFOX_OFFLINE, FIREFOX_PREFS, WEBKIT_OFFLINE, offlineLaunchOptions } from './offline-launch'

beforeEach(() => {
  vi.stubEnv('RIPPLE_WEBKIT', undefined)
  vi.stubEnv('RIPPLE_FIREFOX', undefined)
})
afterEach(() => { vi.unstubAllEnvs() })

describe('offlineLaunchOptions', () => {
  it('keeps Chromium launchOptions intact and puts the resolver block before spec args', () => {
    const options = offlineLaunchOptions('chromium', {
      executablePath: '/custom/chrome',
      headless: true,
      args: ['--mute-audio', '--host-resolver-rules=MAP custom.test 127.0.0.1'],
    })
    expect(options.executablePath).toBe('/custom/chrome')
    expect(options.headless).toBe(true)
    expect(options.args).toEqual([CHROMIUM_OFFLINE, '--mute-audio', '--host-resolver-rules=MAP custom.test 127.0.0.1'])
  })

  it('strips Chromium launch options on Firefox, uses RIPPLE_FIREFOX, and puts its own prefs under spec prefs', () => {
    vi.stubEnv('RIPPLE_FIREFOX', '/custom/firefox')
    const options = offlineLaunchOptions('firefox', {
      executablePath: '/custom/chrome',
      headless: true,
      args: ['--mute-audio'],
      ignoreDefaultArgs: ['--disable-popup-blocking'],
      firefoxUserPrefs: { 'network.proxy.no_proxies_on': 'localhost, 127.0.0.1, custom.local' },
    })
    expect(options).toEqual({
      executablePath: '/custom/firefox',
      headless: true,
      firefoxUserPrefs: { ...FIREFOX_PREFS, ...FIREFOX_OFFLINE, 'network.proxy.no_proxies_on': 'localhost, 127.0.0.1, custom.local' },
    })
    expect(options.firefoxUserPrefs!['media.volume_scale'], 'every browser started here is silent').toBe('0.0')
  })

  it('strips Chromium launch options on WebKit, uses RIPPLE_WEBKIT, and applies WEBKIT_OFFLINE unless proxy is set', () => {
    const stripped = offlineLaunchOptions('webkit', {
      executablePath: '/custom/chrome',
      headless: true,
      args: ['--mute-audio', '--disable-features=Foo'],
      ignoreDefaultArgs: ['--disable-popup-blocking'],
    })
    expect(stripped).toEqual({ headless: true, executablePath: undefined, proxy: WEBKIT_OFFLINE })

    vi.stubEnv('RIPPLE_WEBKIT', '/custom/webkit')
    const withEnv = offlineLaunchOptions('webkit', { headless: true })
    expect(withEnv).toEqual({ headless: true, executablePath: '/custom/webkit', proxy: WEBKIT_OFFLINE })

    const customProxy = { server: 'socks5://127.0.0.1:9999', bypass: 'localhost' }
    const overridden = offlineLaunchOptions('webkit', { proxy: customProxy })
    expect(overridden).toEqual({ executablePath: '/custom/webkit', proxy: customProxy })
  })

  it('blocks nothing against a deployed origin and keeps launchOptions intact on unknown browsers', () => {
    const base = {
      executablePath: '/custom/bin',
      args: ['--mute-audio'],
      firefoxUserPrefs: { 'media.volume_scale': '0.0' },
      proxy: { server: 'http://127.0.0.1:8888' },
    }
    expect(offlineLaunchOptions('chromium', base, true)).toEqual(base)
    expect(offlineLaunchOptions('firefox', base, true)).toEqual({
      executablePath: undefined,
      firefoxUserPrefs: FIREFOX_PREFS,
      proxy: { server: 'http://127.0.0.1:8888' },
    })
    expect(offlineLaunchOptions('webkit', base, true)).toEqual({
      executablePath: undefined,
      firefoxUserPrefs: { 'media.volume_scale': '0.0' },
      proxy: { server: 'http://127.0.0.1:8888' },
    })
    expect(offlineLaunchOptions('other', base, false)).toEqual(base)
  })
})
