import type { ReactNode, RefObject } from 'react'
import type { EmbeddedOptions } from '@banou/media-player/embed'
import type { MediaPlayerHandle } from '@banou/media-player/remote'

import { css } from '@emotion/react'
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { exitFullscreen, fullscreenElement, fullscreenEnabled, requestFullscreen } from '@banou/ponyfill/fullscreen'
import { EmbeddedPlayer } from '@banou/media-player/embed'
import { exposePlayer } from '@banou/media-player/remote'
import { mount } from '@fkn/lib/packages'

import { playerRelay } from './player-relay'

const layer = css`
  position: absolute;
  inset: 0;
  z-index: 2;
  --mp-unit: 10px;
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  pointer-events: none;

  &[data-hidden]:not(:hover, :focus-within) {
    visibility: hidden;
    opacity: 0;
  }
  @media (prefers-reduced-motion: no-preference) {
    transition: opacity 100ms, visibility 100ms;
  }
`

const subscribeFullscreen = (changed: () => void) => {
  document.addEventListener('fullscreenchange', changed)
  document.addEventListener('webkitfullscreenchange', changed)
  return () => {
    document.removeEventListener('fullscreenchange', changed)
    document.removeEventListener('webkitfullscreenchange', changed)
  }
}

const Unavailable = ({ fallback }: { fallback: () => void }) => {
  useLayoutEffect(fallback, [fallback])
  return null
}

type Props = {
  stage: RefObject<HTMLElement | null>
  setClock: (media: MediaPlayerHandle | null) => void
  identity: string
  options: EmbeddedOptions
  overlay: ReactNode
  children: ReactNode
  keepVisible: boolean
  fallback: () => void
}

/** One frame for this visit to /watch. Only its video number changes and the file's identity stays in Ripple. */
export const OwnPlayer = ({ stage, setClock, identity, options, overlay, children, keepVisible, fallback }: Props) => {
  const [video, setVideo] = useState({ identity, number: 1 })
  if (video.identity !== identity) setVideo({ identity, number: video.number + 1 })
  const [player, setPlayer] = useState<MediaPlayerHandle | null>(null)
  const [hostFullscreen, setHostFullscreen] = useState<boolean | null>(null)
  const [autoplayNext, setAutoplayNext] = useState<boolean | null>(null)
  const active = useSyncExternalStore(subscribeFullscreen, () => fullscreenElement(document) === stage.current && !!stage.current)
  const visible = useSyncExternalStore((changed) => {
    player?.addEventListener('controlsvisiblechange', changed)
    return () => player?.removeEventListener('controlsvisiblechange', changed)
  }, () => player?.controlsVisible ?? true)

  useEffect(() => {
    if (!player) return
    setClock(player)
    const stop = exposePlayer(player, { player: playerRelay(player, setHostFullscreen, setAutoplayNext) })
    return () => {
      stop()
      setClock(null)
    }
  }, [player, setClock])

  // The widget's port does not own fullscreen. A parent that took it over keeps the button, key and double-click.
  const request = () => {
    if (hostFullscreen !== null) {
      player?.dispatchEvent(new Event('fullscreenrequest'))
    } else if (stage.current) {
      void (active ? exitFullscreen(document) : requestFullscreen(stage.current)).catch(() => {})
    }
  }

  return (
    <>
      <EmbeddedPlayer
        mount={mount}
        video={video.number}
        {...options}
        autoplayNext={autoplayNext ?? undefined}
        onAutoplayNextChange={autoplayNext === null ? undefined : setAutoplayNext}
        fullscreen={hostFullscreen !== null || fullscreenEnabled(document) ? { active: hostFullscreen ?? active, request } : undefined}
        onPlayer={setPlayer}
        fallback={<Unavailable fallback={fallback}/>}
      />
      <div css={layer} data-hidden={!visible && !keepVisible ? '' : undefined} onPointerDown={() => player?.blurMenus()}>
        {overlay}
      </div>
      {children}
    </>
  )
}
