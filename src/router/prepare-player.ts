import { prepareWidget } from '@fkn/lib/packages'

import { prefersBuiltInPlayer } from './player-choice'

export const PLAYER_PACKAGE = 'npm:@banou/media-player'
export const PLAYER_WIDGET = 'player'
export const PLAYER_PROTOCOL = 'fkn-video-player@1'

/** Keeps the hosted Media Player widget ready for offline playback without showing it. */
export const preparePlayerWidget = async (): Promise<void> => {
  if (prefersBuiltInPlayer() || navigator.onLine === false) return
  try {
    await prepareWidget(PLAYER_PACKAGE, { widget: PLAYER_WIDGET, protocol: PLAYER_PROTOCOL })
  } catch {
    // Rejections ('denied', 'unavailable', 'invalid', 'unsupported') leave online playback and fallback untouched.
  }
}
