import type { MountPackage } from '@banou/media-player/embed'

import { expose } from 'osra'

type Fixture = {
  mounts?: number
  opened?: number
  disconnected?: number
  metadata?: unknown[]
  reads?: string[]
  prepares?: [string, { widget: string, protocol: string }][]
}

export const prepareWidget = async (uri: string, options: { widget: string, protocol: string }): Promise<{ version: string }> => {
  const test = window as Fixture
  ;(test.prepares ??= []).push([uri, { widget: options.widget, protocol: options.protocol }])
  return { version: '0.10.86' }
}

/** The local host gives the installed package its own origin and a port, with no account or live broker. */
export const mount: MountPackage = async (uri, { iframe, widget, protocol, payload, signal }) => {
  const test = window as Fixture
  test.mounts = (test.mounts ?? 0) + 1
  if (uri !== 'npm:@banou/media-player' || widget !== 'player' || protocol !== 'fkn-video-player@1') throw Error('Unknown widget')
  const src = localStorage.getItem('test:widget')
  if (!src) throw Error('Load refused')
  const { promise: closed, resolve } = Promise.withResolvers<void>()
  const lifetime = new AbortController()
  const close = () => {
    if (lifetime.signal.aborted) return
    test.disconnected = (test.disconnected ?? 0) + 1
    lifetime.abort()
    resolve()
  }
  signal.addEventListener('abort', close, { once: true })
  const origin = new URL(src).origin
  await new Promise<void>((ready, reject) => {
    let first = true
    window.addEventListener('message', event => {
      if (event.source !== iframe.contentWindow || event.origin !== origin || event.data?.type !== 'fkn-packages-ready') return
      if (first) { first = false; ready() }
      else close()
    }, { signal: lifetime.signal })
    lifetime.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true })
    iframe.src = src
  })
  const { port1: port, port2 } = new MessageChannel()
  iframe.contentWindow!.postMessage({ type: 'fkn-packages-port', from: location.origin, protocol, uri, name: '@banou/media-player', version: '0.10.86' }, origin, [port2])
  const app = payload as { call: (n: number, key: string, args: unknown[]) => Promise<unknown> }
  const call = app.call
  app.call = (n, key, args) => {
    if (key === 'read' || key === 'thumbnailRead') (test.reads ??= []).push(key)
    return call(n, key, args)
  }
  const remote = await expose(app as never, { transport: port, key: 'fkn-packages-connection', unregisterSignal: lifetime.signal }) as { show: (n: number, data: unknown[]) => Promise<void> }
  test.opened = (test.opened ?? 0) + 1
  return {
    remote: { show: (n: number, data: unknown[]) => {
      test.metadata ??= []
      test.metadata.push([n, data])
      return remote.show(n, data)
    } },
    port,
    closed,
  }
}
