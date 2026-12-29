/*
 * `test` and `expect` for the e2e:local specs, in a browser that reaches nothing off this machine. Every local spec
 * imports these (tests/lanes.test.ts checks it); the swarm and rig lanes keep Playwright's own.
 *
 * The published @fkn/lib has https://fkn.app built in as its broker, so the app under test loads fkn.app's frames
 * and reserves a port on a production relay like any visitor. A route() never sees the relay's WebTransport
 * session, so Chromium blocks at its resolver, Firefox routes non-local hosts to a dead loopback SOCKS5 proxy, and
 * WebKit routes non-local hosts to a dead loopback HTTP proxy (tests/offline-launch.ts). Measured 2026-11-15 on
 * Chrome 156 and 2026-11-22 on Firefox 1555: fetch, WebSocket and WebTransport to a name, an IPv4 or an IPv6 literal
 * all fail before leaving the machine. Measured 2026-11-28 on WebKit 26.5 (build 2311): fetch, WebSocket and
 * cross-origin iframes to names, IPv4 and IPv6 literals fail in 1 to 50 ms before leaving the machine; an init script
 * clears iceServers on RTCPeerConnection so WebRTC makes no external STUN lookup or UDP traffic (measured 0
 * RTCPeerConnections created with the VPN off against a remote wss:// tracker). WebRTC sends to an address without
 * asking the resolver, so on Chrome and Firefox a STUN server named by its address is still reached; ripple names its
 * STUN host, which the block refuses. With no relay to reach, an engine with the VPN on starts only once its 8 s port
 * reservation has given up, so every page starts with the VPN off, whose engine reserves no port, except in the specs
 * VPN_ON names. A torrent a spec adds goes straight in, except in magnet-link.spec.ts, where Ripple asks as it does for a
 * person.
 */
import type { BrowserContext } from '@playwright/test'
import { test as base, expect } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { offlineLaunchOptions } from './offline-launch'

export { expect }

/**
 * Grants clipboard permissions suited to the engine: WebKit allows clipboard writes natively, rejects `clipboard-write`
 * as an unknown permission name, and accepts `clipboard-read`. Firefox knows neither, and
 * FIREFOX_PREFS allows both.
 */
export const grantClipboard = async (context: BrowserContext, browserName: string, options?: { origin?: string }) => {
  if (browserName !== 'firefox') await context.grantPermissions(browserName === 'webkit' ? ['clipboard-read'] : ['clipboard-read', 'clipboard-write'], options)
}

/**
 * Lets two pages of this machine reach each other over WebRTC. A granted microphone is what makes Chrome hand a page its
 * real address in place of an mDNS name, which nothing here could resolve; Firefox does by FIREFOX_PREFS.
 */
export const grantLoopbackPeers = async (context: BrowserContext, origin: string) => {
  if (context.browser()?.browserType().name() !== 'firefox') await context.grantPermissions(['microphone'], { origin })
}

// a run against a deployed origin (RIPPLE_TEST_BASE_URL in playwright.config.ts) is meant to reach it
const DEPLOYED = !!process.env.RIPPLE_TEST_BASE_URL

/** The specs that keep the VPN on: those that test the VPN, the relay, inbound peers, the transport or FKN's quota. */
const VPN_ON = ['home-language.spec.ts', 'name-lookups.spec.ts', 'vpn-off.spec.ts', 'vpn-surfaces.spec.ts']

const isLocal = (url: string) => {
  const { protocol, hostname } = new URL(url)
  return !/^https?:$/.test(protocol) || ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
}

const reached: string[] = []

const definedEnv = (entries: NodeJS.ProcessEnv | Record<string, string | number | boolean> | undefined): Record<string, string | number | boolean> =>
  Object.fromEntries(Object.entries(entries ?? {}).filter((pair): pair is [string, string | number | boolean] => pair[1] !== undefined))

export const test = base.extend<{ onlyLocal: void }>({
  // under whatever launchOptions a spec sets, and first, so a spec that names rules or prefs of its own replaces these
  browser: [async ({ playwright, browserName, launchOptions }, use) => {
    const effectiveLaunch = offlineLaunchOptions(browserName, launchOptions, DEPLOYED)
    const offline = !DEPLOYED && (browserName === 'chromium' || browserName === 'firefox' || browserName === 'webkit')
    const browser = await playwright[browserName].launch(effectiveLaunch)
    // every context a spec opens, and the default one, which Playwright opens through this too
    const newContext = browser.newContext.bind(browser)
    const persistent = new Set<{ context: BrowserContext, dir: string }>()
    browser.newContext = async (options) => {
      let context: BrowserContext
      if (browserName === 'webkit') {
        const dir = mkdtempSync(join(tmpdir(), 'ripple-wk-'))
        // macOS WebKit's ephemeral browser.newContext() rejects navigator.storage.getDirectory(), while a persistent
        // context shares OPFS under ~/Library/WebKit/org.webkit.Playwright unless CFFIXED_USER_HOME isolates it per context
        const env = process.platform === 'darwin'
          ? { ...definedEnv(process.env), ...definedEnv(effectiveLaunch.env), CFFIXED_USER_HOME: dir }
          : effectiveLaunch.env
        // WebKit has no mute switch; persistent context isolates OPFS per test
        context = await playwright.webkit.launchPersistentContext(dir, {
          ...effectiveLaunch,
          ...options,
          ...(env ? { env } : {}),
        })
        const entry = { context, dir }
        persistent.add(entry)
        const close = context.close.bind(context)
        context.close = async (closeOptions) => {
          persistent.delete(entry)
          try { await close(closeOptions) } finally { rmSync(dir, { recursive: true, force: true }) }
        }
        const openPage = context.newPage.bind(context)
        let initialUsed = false
        context.newPage = async () => {
          if (!initialUsed) {
            initialUsed = true
            const initial = context.pages()[0]
            if (initial && !initial.isClosed() && initial.url() === 'about:blank') return initial
          }
          return openPage()
        }
      } else {
        context = await newContext(options)
      }
      context.on('response', (response) => { if (!isLocal(response.url())) reached.push(response.url()) })
      if (offline && browserName === 'webkit') {
        await context.addInitScript(() => {
          const Orig = window.RTCPeerConnection
          if (!Orig) return
          class OfflineRTCPeerConnection extends Orig {
            constructor (config?: RTCConfiguration) { super(config ? { ...config, iceServers: [] } : { iceServers: [] }) }
          }
          window.RTCPeerConnection = OfflineRTCPeerConnection
        })
      }
      if (browserName === 'firefox') {
        // the input of a file chooser that Playwright answers is told first that it was cancelled (Firefox 159)
        await context.addInitScript(() => {
          window.addEventListener('cancel', (event) => { if (event.target instanceof HTMLInputElement) event.stopImmediatePropagation() }, true)
        })
      }
      if (basename(base.info().file) !== 'magnet-link.spec.ts') {
        // only where nothing is stored: a spec that turns the question on may run its own script before this one
        await context.addInitScript(() => { try { localStorage.getItem('ripple:add-dialog') ?? localStorage.setItem('ripple:add-dialog', '0') } catch { /* a frame with no storage */ } })
      }
      if (offline && !VPN_ON.includes(basename(base.info().file))) {
        await context.addInitScript(() => { try { localStorage.setItem('ripple:vpn', 'off') } catch { /* a frame with no storage */ } })
      }
      // The offline journeys exercise Ripple's bundled player. The widget tests supply a local Media Player package.
      if (offline && basename(base.info().file) !== 'own-player.spec.ts') {
        await context.addInitScript(() => { try { localStorage.setItem('ripple:player', 'ripple') } catch { /* a frame with no storage */ } })
      }
      return context
    }
    try {
      await use(browser)
    } finally {
      for (const entry of [...persistent]) {
        try { await entry.context.close() } catch {}
      }
      await browser.close()
    }
  }, { scope: 'worker', timeout: 0 }],
  // the app still asks for fkn.app on every page and the block refuses it, so a response is a request that got past
  // eslint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies off this pattern
  onlyLocal: [async ({}, use) => {
    reached.length = 0
    await use()
    if (!DEPLOYED) expect(reached, 'a request reached past this machine').toEqual([])
  }, { auto: true }],
})
