import type { Ripple, RipplePlugin } from '@banou/ripple'

import { fetch as relayFetch } from '@fkn/lib/cloud'

const SERVER = 'https://files.example.com'
const headers = { authorization: 'Bearer 0123456789' }

export const createPlugin = (ripple: Promise<Ripple>): RipplePlugin => {
  let vpn = true
  void ripple.then((remote) => { vpn = remote.vpn; return remote.on('vpn', (on) => { vpn = on }) })
  const ask = (path: string, init: RequestInit) => (vpn ? relayFetch : fetch)(`${SERVER}/${path}`, init)

  return {
    asks: ['serve'],
    serve: async ({ infoHash }) => {
      const lacks = await ask(infoHash, { method: 'HEAD', headers }).then(({ status }) => status === 404, () => false)
      return lacks ? null : {
        read: async (file, offset, length, { signal }) => {
          const range = `bytes=${offset}-${offset + length - 1}`
          const response = await ask(`${infoHash}/${file}`, { headers: { ...headers, range }, signal })
          if (response.status !== 206) throw new Error(`The server answered ${response.status}`)
          return new Uint8Array(await response.arrayBuffer())
        },
      }
    },
  }
}
