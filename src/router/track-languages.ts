import type { LinkLanguages } from './embed-link'

export const AUDIO_LANGUAGE_KEY = 'ripple:audio-language'
export const SUBTITLE_LANGUAGE_KEY = 'ripple:subtitle-language'
export const OFF = 'off'
export const ORIGINAL = 'original'

/** As the player takes them: `subtitles` null for off, a language absent when none was picked, `alwaysSubtitles` absent as true. */
export type TrackLanguages = { audio?: string, subtitles?: string | null, alwaysSubtitles?: boolean }

/** The link's languages win over the saved ones. `original` becomes no audio language, which starts the file on its original. */
export const startLanguages = ({ audio, subtitles, alwaysSubtitles }: LinkLanguages, saved: TrackLanguages): TrackLanguages => ({
  ...saved,
  ...audio ? { audio: audio === ORIGINAL ? undefined : audio } : {},
  ...subtitles ? { subtitles: subtitles === OFF ? null : subtitles } : {},
  ...alwaysSubtitles ? { alwaysSubtitles: alwaysSubtitles === '1' } : {},
})

export const savedLanguages = (read: (key: string) => string | null): TrackLanguages => {
  try {
    const audio = read(AUDIO_LANGUAGE_KEY)
    const subtitles = read(SUBTITLE_LANGUAGE_KEY)
    return {
      ...audio ? { audio } : {},
      ...subtitles ? { subtitles: subtitles === OFF ? null : subtitles } : {},
    }
  } catch {
    return {}
  }
}
