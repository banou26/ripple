import type { MediaPlayerHandle, ServedPlayer } from '@banou/media-player/remote'

/** Ripple's parent controls the widget through a second player connection. The media alone omits the menus and their events. */
export const playerRelay = (
  player: MediaPlayerHandle,
  onHostFullscreen: ServedPlayer['onHostFullscreen'],
  onAutoplayNext: ServedPlayer['onAutoplayNext'],
): ServedPlayer => ({
  addEventListener: player.addEventListener.bind(player),
  removeEventListener: player.removeEventListener.bind(player),
  dispatchEvent: player.dispatchEvent.bind(player),
  get chapters() { return player.chapters },
  get controlsVisible() { return player.controlsVisible },
  get endingOffered() { return player.endingOffered },
  get autoplayNext() { return player.autoplayNext },
  get sleepTimer() { return player.sleepTimer },
  onHostFullscreen,
  onAutoplayNext,
  onEndingOffered: (value) => { player.endingOffered = value },
  onSleepTimer: (value) => { player.sleepTimer = value ?? null },
  onPreviousEpisode: (value) => { player.previousEpisode = value ?? null },
  onNextEpisode: (value) => { player.nextEpisode = value ?? null },
  onSourceSwitch: (value) => { player.sourceSwitch = value ?? null },
  onBrowseSubtitles: (value) => { player.browseSubtitles = value ?? null },
  onExternalSubtitles: (tracks) => player.setExternalSubtitles(tracks ?? []),
  onProvideExternalSubtitle: (id, content, error) => player.provideExternalSubtitle(id, content, error),
  onSelectExternalSubtitle: (id) => player.selectExternalSubtitle(id),
  onBlurMenus: () => player.blurMenus(),
})
