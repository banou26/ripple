import type { LaunchOptions } from '@playwright/test'

export const CHROMIUM_OFFLINE = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'

/*
 * What Firefox needs in place of the flags and permissions the specs give Chromium: silence, a film that starts by itself,
 * the clipboard, two pages of this machine that reach each other over WebRTC, and a framed site's storage kept apart, as
 * Firefox ships it and Playwright's build does not.
 */
export const FIREFOX_PREFS: Readonly<Record<string, string | number | boolean>> = {
  'media.volume_scale': '0.0',
  'media.autoplay.default': 0,
  'media.autoplay.blocking_policy': 0,
  'dom.events.testing.asyncClipboard': true,
  'media.peerconnection.ice.loopback': true,
  'media.peerconnection.ice.obfuscate_host_addresses': false,
  'network.cookie.cookieBehavior': 5,
}

/*
 * Firefox has no Chromium-style host resolver flag, so non-local traffic goes to a dead loopback SOCKS5 proxy with
 * remote DNS and DoH off. Measured 2026-11-22 on Firefox 1555: fetch to a host, IPv4 or IPv6 literal, WebSocket,
 * WebTransport and cross-origin iframes all fail in under 10 ms, while localhost, 127.0.0.1, [::1] and Playwright's
 * route() still work. The specs' own tracker is this machine, by the name they give it.
 */
export const FIREFOX_OFFLINE: Readonly<Record<string, string | number | boolean>> = {
  'network.proxy.type': 1,
  'network.proxy.socks': '127.0.0.1',
  'network.proxy.socks_port': 1,
  'network.proxy.socks_version': 5,
  'network.proxy.socks_remote_dns': true,
  'network.proxy.no_proxies_on': 'localhost, 127.0.0.1, ::1, ripple-tracker.test',
  'network.dns.localDomains': 'ripple-tracker.test',
  'network.proxy.allow_hijacking_localhost': false,
  'network.trr.mode': 5,
}

/*
 * WebKit has neither host-resolver flags nor Firefox prefs, so non-local traffic routes through a closed
 * loopback HTTP proxy while loopback hosts stay on the bypass list.
 */
export const WEBKIT_OFFLINE = {
  server: 'http://127.0.0.1:1',
  bypass: 'localhost,127.0.0.1,::1',
} as const

/**
 * Adds the browser's offline block under whatever `launchOptions` the project or spec set, keeping `executablePath`,
 * mute flags and every other option intact. The offline block goes first so a spec that names rules or prefs of its
 * own replaces it. On Firefox and WebKit, Chromium-only flags and `executablePath` overrides from spec `test.use` are
 * stripped, so each uses `RIPPLE_FIREFOX` or `RIPPLE_WEBKIT` (or Playwright's own) rather than inheriting Chromium options.
 */
export const offlineLaunchOptions = (browserName: string, launchOptions: LaunchOptions = {}, deployed = false): LaunchOptions => {
  const { args, ignoreDefaultArgs: _ignore, executablePath: _chrome, ...rest } = launchOptions
  if (browserName === 'webkit') {
    return {
      ...rest,
      executablePath: process.env.RIPPLE_WEBKIT || undefined,
      ...(deployed ? {} : { proxy: launchOptions.proxy ?? { ...WEBKIT_OFFLINE } }),
    }
  }
  if (browserName === 'firefox') {
    return {
      ...rest,
      executablePath: process.env.RIPPLE_FIREFOX || undefined,
      firefoxUserPrefs: { ...FIREFOX_PREFS, ...(deployed ? {} : FIREFOX_OFFLINE), ...launchOptions.firefoxUserPrefs },
    }
  }
  if (browserName === 'chromium' && !deployed) return { ...launchOptions, args: [CHROMIUM_OFFLINE, ...(args ?? [])] }
  return launchOptions
}
