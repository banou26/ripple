import { useCadence } from '@banou/media-player/cadence'
import workerUrl from '@banou/media-player/cadence-worker.js?no-inline&url'
import decoderUrl from '@banou/media-player/cadence-video.wasm?no-inline&url'

import wasmUrl from '../vendor/flyhigh/flyhigh_web_bg.wasm?no-inline&url'
import weightsUrl from '../vendor/flyhigh/flyhighfg.bin?no-inline&url'
import manifestUrl from '../vendor/flyhigh/flyhighfg.json?no-inline&url'
import graphUrl from '../vendor/flyhigh/graph.json?no-inline&url'

const assets = { workerUrl, decoderUrl, flyHigh: { wasmUrl, weightsUrl, manifestUrl, graphUrl } }

/** Video enhancement for `/watch`: Cadence for anime, FlyHigh Engine for other video. */
export const useRippleCadence = (anime?: boolean) => useCadence(assets, anime)
