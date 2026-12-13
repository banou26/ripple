import type { SwitchableLayer, VideoLayer } from '@banou/media-player'

import { attachCadence } from '@banou/cadence'
import workerUrl from '@banou/cadence/worker.js?no-inline&url'
import decoderUrl from '@banou/media-player/cadence-video.wasm?no-inline&url'

const mount: VideoLayer = (surface) => attachCadence({ ...surface, workerUrl, decoderUrl })

/** Opt-in WebGPU motion-interpolation layer offered inside the watch player Settings menu. */
export const cadence: SwitchableLayer = {
  label: 'Cadence',
  preference: 'media-player.cadence',
  get available () {
    return typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean(navigator.gpu) && typeof OffscreenCanvas !== 'undefined'
  },
  mount,
}
