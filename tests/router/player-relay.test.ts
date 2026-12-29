import type { ServedPlayer } from '@banou/media-player/remote'

import { exposePlayer, mediaPlayer, SERVED_EVENTS } from '@banou/media-player/remote'
import { expect, it, vi } from 'vitest'

import { playerRelay } from '../../src/router/player-relay'

it('serves the widget through a second frame, including the control requests, replies and teardown', async () => {
  const inner = new MessageChannel()
  const outer = new MessageChannel()
  const media = Object.assign(new EventTarget(), {
    duration: 80, currentTime: 3, paused: true, seeking: false, readyState: 4, volume: 0.7, muted: false, playbackRate: 1,
    play: async () => { media.paused = false; media.dispatchEvent(new Event('play')) },
    pause: () => { media.paused = true; media.dispatchEvent(new Event('pause')) },
  })
  const controls = Object.assign(new EventTarget(), {
    chapters: [{ start: 0, end: 12, title: 'Opening' }], endingOffered: true, autoplayNext: false,
    controlsVisible: false, sleepTimer: null,
    onHostFullscreen: vi.fn(), onEndingOffered: vi.fn(), onAutoplayNext: vi.fn(), onSleepTimer: vi.fn(),
    onNextEpisode: vi.fn(), onPreviousEpisode: vi.fn(), onSourceSwitch: vi.fn(), onBrowseSubtitles: vi.fn(),
    onExternalSubtitles: vi.fn(), onProvideExternalSubtitle: vi.fn(), onSelectExternalSubtitle: vi.fn(), onBlurMenus: vi.fn(),
  }) satisfies ServedPlayer
  const stopInner = exposePlayer(media, { transport: inner.port1, player: controls })
  const mirror = mediaPlayer(inner.port2)
  const fullscreen = vi.fn()
  const autoplay = vi.fn()
  const relay = playerRelay(mirror, fullscreen, autoplay)
  await mirror.ready
  const stopOuter = exposePlayer(mirror, { transport: outer.port1, player: relay })
  const host = mediaPlayer(outer.port2, { fullscreen: true })
  try {
    await host.ready
    expect(host.chapters).toEqual(controls.chapters)
    expect(host.duration).toBe(80)
    expect(host.controlsVisible).toBe(false)
    await host.play()
    await expect.poll(() => media.paused).toBe(false)
    host.currentTime = 19
    host.volume = 0.25
    host.playbackRate = 1.5
    host.pause()
    await expect.poll(() => [media.currentTime, media.volume, media.playbackRate, media.paused]).toEqual([19, 0.25, 1.5, true])
    host.nextEpisode = 'Next'
    host.previousEpisode = true
    host.sourceSwitch = 'Other source'
    host.browseSubtitles = 'More'
    host.autoplayNext = true
    host.fullscreen = true
    host.endingOffered = false
    host.sleepTimer = 'episode'
    host.setExternalSubtitles([{ id: 'fr', label: 'French', language: 'fr', format: 'srt' }])
    host.selectExternalSubtitle('fr')
    host.blurMenus()
    await expect.poll(() => controls.onBlurMenus.mock.calls.length).toBe(1)
    expect(controls.onNextEpisode).toHaveBeenCalledWith('Next')
    expect(controls.onPreviousEpisode).toHaveBeenCalledWith(true)
    expect(controls.onSourceSwitch).toHaveBeenCalledWith('Other source')
    expect(controls.onBrowseSubtitles).toHaveBeenCalledWith('More')
    expect(controls.onEndingOffered).toHaveBeenCalledWith(false)
    expect(controls.onSleepTimer).toHaveBeenCalledWith('episode')
    expect(autoplay).toHaveBeenLastCalledWith(true)
    expect(fullscreen).toHaveBeenLastCalledWith(true)
    expect(controls.onExternalSubtitles).toHaveBeenCalledWith([expect.objectContaining({ id: 'fr' })])
    expect(controls.onSelectExternalSubtitle).toHaveBeenCalledWith('fr')

    const heard: string[] = []
    const requests = ['nextrequest', 'previousrequest', 'sourceswitchrequest', 'subtitlesbrowserequest']
    for (const name of requests) host.addEventListener(name, () => heard.push(name))
    host.addEventListener('subtitleloadrequest', event => {
      host.provideExternalSubtitle((event as CustomEvent<{ trackId: string }>).detail.trackId, 'Bonjour')
    })
    for (const name of requests) controls.dispatchEvent(new Event(name))
    controls.controlsVisible = true
    controls.dispatchEvent(new Event('controlsvisiblechange'))
    controls.dispatchEvent(new CustomEvent('subtitleloadrequest', { detail: { trackId: 'fr' } }))
    await expect.poll(() => controls.onProvideExternalSubtitle.mock.calls.length).toBe(1)
    expect(heard).toEqual(requests)
    expect(host.controlsVisible).toBe(true)
    expect(controls.onProvideExternalSubtitle).toHaveBeenCalledWith('fr', 'Bonjour', undefined)
    const request = vi.fn()
    host.addEventListener('fullscreenrequest', request)
    relay.dispatchEvent(new Event('fullscreenrequest'))
    await expect.poll(() => request.mock.calls.length).toBe(1)
    const removed = vi.spyOn(relay, 'removeEventListener')
    stopOuter()
    await expect.poll(() => host.duration).toBe(0)
    expect(removed.mock.calls.map(([name]) => name)).toEqual(SERVED_EVENTS)
  } finally {
    host.destroy()
    stopOuter()
    mirror.destroy()
    stopInner()
    for (const channel of [inner, outer]) {
      channel.port1.close()
      channel.port2.close()
    }
  }
})
