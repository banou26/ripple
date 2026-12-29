# Ripple

Download and stream torrents in your browser. Ripple runs a real BitTorrent engine
([libtorrent](https://www.libtorrent.org), compiled to WebAssembly) in the page, reaches peers
through the [FKN](https://fkn.app) relay, or with the VPN off straight from the browser over WebRTC
(in FKN Desktop over your own connection too), and plays a video while it downloads. There is nothing to install and no Ripple server.

- Live at [torrent.fkn.app](https://torrent.fkn.app), and inside FKN at
  [fkn.app/app/npm:@banou/ripple](https://fkn.app/app/npm:@banou/ripple)
- Published on npm as [`@banou/ripple`](https://www.npmjs.com/package/@banou/ripple)

## Features

- **Add a magnet or a `.torrent`.** Paste it, drop it, or open it from your system once Ripple is
  installed as an app, which then opens `magnet:` links and `.torrent` files.
- **Watch while it downloads**, with subtitles, a choice of audio track and a Normalize volume
  switch.
- **Pick the files you want** before the download starts.
- **Keep files in the browser or in a folder on your disk**, and save one file, or a zip of
  several.
- **Create a torrent** from files or a folder (v1, v2 or hybrid, private with a source tag, web
  seeds) and seed it straight from those files.
- **Groups.** Put torrents in groups, a torrent in as many as you like, show one group at a time,
  and share one by a link that copies it into someone else's list.
- **Your library on every device.** Signed in to FKN, your list, its groups, thumbnails and .torrent
  files sync, encrypted in your browser before they leave it.
- **Share links** that open the player or a download page, which other sites can embed.
- **One engine for all your tabs.** One tab runs it and the others use it.
- **Speed limits** for everything or per torrent, and the peers, trackers, files and all-time share
  ratio of each torrent.
- **A VPN switch.** On, peers and trackers see the FKN relay's address. Off, Ripple reaches WebRTC
  peers straight from the browser, and in FKN Desktop every peer over your own connection, unmetered,
  and they see yours.
- **No Ripple account and no analytics.**

## How it is built

- **UI**: React 19, routed with React Router 7 and styled with Emotion, in `src/router` and
  `src/components`.
- **Engine**: [`libtorrent-wasm`](https://www.npmjs.com/package/libtorrent-wasm) in a Web Worker
  (`src/torrent/worker.ts`), driven from the page by `src/torrent/client.ts`. One tab holds it
  under a Web Lock and the others reach it over a BroadcastChannel (`engine-election.ts`,
  `engine-share.ts`).
- **Network**: `@fkn/lib/net` and `@fkn/lib/dgram`, carried through the FKN relay (`relayWorker`
  bridges the worker). Inbound peers reach a port the relay reserves, and the relay looks names up.
  WebRTC peers come through `libtorrent-wasm/webtorrent` (`src/torrent/webrtc-peers.ts`): with the
  VPN on over the engine's own WebRTC stack and a UDP socket of the relay, with it off over the
  browser's `RTCPeerConnection`. With it off the engine asks FKN for the person's own connection, which
  FKN Desktop gives and a browser refuses (`src/torrent/relay-sockets.ts`). `src/torrent/vpn-config.ts`
  names the trackers and the STUN host, and holds the one constant that stops all of it.
- **Storage**: OPFS, or a folder you grant (`src/torrent/hybrid-storage.ts`). The list, resume data
  and thumbnails are in IndexedDB.
- **Player**: [`@banou/media-player`](https://www.npmjs.com/package/@banou/media-player) at
  `/watch` (`src/router/embed.tsx`), with libav-wasm and jassub.
- **Sync**: `src/torrent/use-cloud-backup.ts`, `src/torrent/thumbnail-sync.ts` and
  `src/torrent/torrent-file-sync.ts`, under `ripple/` in the FKN account's storage.

## Development

Use Node 24 (`.node-version` names 24.21.0).

```sh
npm ci
npm run dev            # http://localhost:4560
npm run build          # the site and the npm package, into build/
npm test               # unit tests (vitest, node)
npm run test:browser   # component tests in Chrome, a few in Firefox and WebKit
npm run typecheck
npm run lint           # vp lint
```

Off CI, WebKit runs only where `RIPPLE_WEBKIT_WS` names a Playwright server: `scripts/webkit-server.sh start` starts
one in Docker and prints the address.

The Playwright suites build first, then drive the built site in Chrome:

| command | what it covers |
| --- | --- |
| `npm run test:e2e:local` | the app, needing nothing but the browser (and ffmpeg) |
| `npm run test:e2e:swarm` | the engine against real public swarms |
| `npm run test:e2e:rig` | the whole chain against a local swarm, see [tests/swarm-rig](./tests/swarm-rig/README.md) |

The swarm and rig suites need a headful Chrome, because headless Chromium stalls the engine at
0 B/s. Run them under `xvfb-run -a -s "-screen 0 1280x720x24"` so no window opens.

A push to `main` deploys [torrent.fkn.app](https://torrent.fkn.app) (Cloudflare Pages). When Test
passes on that commit and `package.json` names a version the registry does not have yet, it is also
published to npm (`.github/workflows/publish-lib.yml`). Each published version is signed for FKN
with `fkn-sign`.

## Embedding

`/watch` and `/download` are the pages another site puts in an iframe. Both take a magnet and the
same parameters; the path chooses which one renders. `/watch` plays a file, `/download` delivers files.

By default `/watch` opens the viewer's Media Player through FKN. Its saved preferences take priority over
language and sound hints. Ripple keeps the file controls, passes reads for the selected file and serves
the same [remote player](https://www.npmjs.com/package/@banou/media-player) to the framing page across
episodes. The built-in player takes over if the widget cannot open. **Settings > Player > Ripple (FlyHigh)**
keeps the built-in player on this device. The download page opens neither player.

The parameters go after `#`, which a browser never sends, so the server is not told which torrent a
visit is about. A link with them in the query (`?`) still works.

| param | value | meaning |
| --- | --- | --- |
| `magnet` | base64 of the magnet URI | the form to write; permanent |
| `m` | the packed magnet, base64url | what Ripple's own share links write |
| `fileIndex` | a file index | the file `/watch` plays (the largest video if absent); the fallback `/download` uses |
| `files` | `all`, `3`, `0-4`, `0,2,5` | what `/download` delivers |
| `language` | a BCP 47 tag, such as `fr` or `es-MX` | the language of the page and of the player's controls, ahead of the one picked in Ripple (if absent, unreadable, or one they have no text in: the one picked, else the first of the browser's languages they have text in) |
| `audio` | a BCP 47 tag, or `original` | the audio language `/watch` starts in, ahead of the one last picked in it (`original`: the file's own) |
| `subtitles` | a BCP 47 tag, or `off` | the subtitle language it starts in, the same way |
| `alwaysSubtitles` | `1` or `0` | `0` starts subtitles off when the audio plays in their language |
| `anime` | `1` or `0` | optional per-play title hint for `/watch` (`1`: anime, `0`: not anime; omitted if unknown) |

Only the built-in player reports a viewer's language picks to the framing window. Media Player keeps
these preferences in its own account. The messages from the built-in player are
`{ ripple: 'picked', audio }`, `{ ripple: 'picked', subtitles }` (null for off) or
`{ ripple: 'picked', alwaysSubtitles: true }`, for the page to start its next media in it.

One of `magnet` or `m` is required, and `m` is read first when both are present. `magnet=` is the
original form and every link written with it keeps working. `m=` is the same torrent packed into a
much shorter link.

```
/watch#magnet=<base64>&fileIndex=3     plays file 3
/download#magnet=<base64>              the whole torrent
/download#magnet=<base64>&files=3      just file 3
/download#magnet=<base64>&files=0-4    files 0 to 4 inclusive, as a zip
/download#magnet=<base64>&files=0,2,5  those three, as a zip
/download#magnet=<base64>&fileIndex=3  same as files=3
```

One file is delivered as that file, and more than one as a single `.zip`. `files` outranks
`fileIndex`. Indices the torrent does not have are dropped, and a selection that resolves to
nothing says so instead of downloading the whole torrent.

**A sandboxed frame needs `allow-downloads`**, or the browser drops the download without an error.
Leaving out `sandbox` works too.

```html
<iframe src="https://torrent.fkn.app/download#magnet=..."
        sandbox="allow-scripts allow-same-origin allow-downloads"></iframe>
```

Why each part works the way it does is in [docs/embedding.md](./docs/embedding.md).

## JavaScript library

Third-party apps can add magnets or `.torrent` files temporarily, select files, stream byte ranges,
and read completed files from `@banou/ripple` over `@fkn/lib/packages`.
Downloads run temporarily inside Ripple's shared origin engine without modifying the person's saved library.

```sh
npm install @banou/ripple @fkn/lib
```

```ts
import { ripple } from '@banou/ripple'

const torrent = await ripple.add({ magnet }, { files: [0] })
try {
  const file = await torrent.file(0)
  const stream = file.stream({ start: 0, end: 1024 * 1024 })
  await torrent.waitForComplete()
  const blob = await file.blob({ type: 'video/mp4' })
} finally {
  await torrent.release()
}
```

## Plugins

A plugin is an FKN package a person adds in Settings, under Plugins: it uses only the switches the person turned on
for it, and puts its buttons in Ripple's header, a torrent's menu and its row in Settings. Ripple keeps no list of
plugins of its own. [Writing a plugin](docs/plugins.md) has the contract, `ripple-plugin@1`, whose types
`@banou/ripple` (or `@banou/ripple/plugin`) exports, and [`examples/group-by-tracker`](examples/group-by-tracker) is a whole one.

## Privacy

Ripple needs no account and runs no analytics. Your list, its groups and your files stay in your
browser, or in a folder you choose. Signed in to FKN, your list, its groups, thumbnails and .torrent
files sync to your FKN account, encrypted in your browser first. With your permission, **Save to Drive**
copies selected files to Drive. **Save finished downloads to Drive** in Settings does this automatically
on this device. A group's link carries its torrents
after the `#`, which no server receives.
Peers and trackers see the FKN relay's address, not yours, unless
you turn the VPN off: they then see your own, and so does the STUN server that tells your browser
its address. The [privacy page](https://torrent.fkn.app/privacy) lists what Ripple keeps and names
each of those hosts (`src/router/privacy.tsx`).

## License

MIT, see [LICENSE](./LICENSE).
