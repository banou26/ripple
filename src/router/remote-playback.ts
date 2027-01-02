import { useCallback, useEffect, useState } from 'react'

export type RemotePlaybackState = 'disconnected' | 'connecting' | 'connected'

type RemotePlaybackLike = EventTarget & {
  state?: RemotePlaybackState
  watchAvailability: (callback: (available: boolean) => void) => Promise<number>
  cancelWatchAvailability: (id?: number) => Promise<void>
  prompt: () => Promise<void>
}

export const isRemotePlaybackDisabled = (video: HTMLVideoElement): boolean =>
  Boolean((video as HTMLVideoElement & { disableRemotePlayback?: boolean }).disableRemotePlayback)
  || video.hasAttribute('disableremoteplayback')

const getRemote = (video: HTMLVideoElement | null): RemotePlaybackLike | null => {
  if (!video || isRemotePlaybackDisabled(video)) return null
  const remote = (video as HTMLVideoElement & { remote?: RemotePlaybackLike }).remote
  if (!remote || typeof remote.prompt !== 'function') return null
  return remote
}

const noop = async () => {}

export const useRemotePlayback = (video: HTMLVideoElement | null): {
  available: boolean
  state: RemotePlaybackState
  prompt: () => Promise<void>
} => {
  const [available, setAvailable] = useState(false)
  const [state, setState] = useState<RemotePlaybackState>('disconnected')

  useEffect(() => {
    setAvailable(false)
    setState('disconnected')
    const remote = getRemote(video)
    if (!video || !remote) return
    let cancelled = false
    let watchId: number | undefined
    const syncState = () => {
      if (!cancelled) setState(remote.state ?? 'disconnected')
    }
    syncState()
    remote.addEventListener('connecting', syncState)
    remote.addEventListener('connect', syncState)
    remote.addEventListener('disconnect', syncState)

    if (typeof remote.watchAvailability === 'function') {
      void remote.watchAvailability((next) => {
        if (!cancelled) setAvailable(!isRemotePlaybackDisabled(video) && next)
      }).then((id) => {
        if (cancelled) void remote.cancelWatchAvailability?.(id).catch(() => {})
        else watchId = id
      }).catch((err: unknown) => {
        if (cancelled) return
        const name = (err as { name?: string } | undefined)?.name
        if (name === 'NotSupportedError') setAvailable(!isRemotePlaybackDisabled(video))
        else setAvailable(false)
      })
    } else {
      setAvailable(true)
    }

    return () => {
      cancelled = true
      remote.removeEventListener('connecting', syncState)
      remote.removeEventListener('connect', syncState)
      remote.removeEventListener('disconnect', syncState)
      if (watchId !== undefined) void remote.cancelWatchAvailability?.(watchId).catch(() => {})
    }
  }, [video])

  const prompt = useCallback(async () => {
    const remote = getRemote(video)
    if (!video || !remote) {
      setAvailable(false)
      return
    }
    try {
      await remote.prompt()
    } catch (err: unknown) {
      const name = (err as { name?: string } | undefined)?.name
      if (name === 'InvalidStateError' || name === 'NotSupportedError') setAvailable(false)
    }
  }, [video])

  return { available, state, prompt: video ? prompt : noop }
}
