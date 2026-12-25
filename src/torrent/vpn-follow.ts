export type VpnFollowing = {
  wanted: () => boolean
  /** Whether this page's engine was started behind the relay, or null when this page runs none. */
  running: () => boolean | null
  /** Whether a page does what a new engine would end, such as creating a torrent. */
  busy: () => Promise<boolean>
  /** Lets the engine write its resume data, for as long as the caller allows. */
  flush: () => Promise<unknown>
  restart: () => void | Promise<void>
}

/**
 * Keeps this page's engine on the transport the stored choice asks for, by replacing it. The function it returns is for
 * when the choice may have changed, and resolves once the engine is on it. One change runs at a time and the choice is
 * read again at every step, so any number of changes end on the last one.
 */
export const vpnFollower = ({ wanted, running, busy, flush, restart }: VpnFollowing, pollMs = 1_000) => {
  let following: Promise<void> | null = null
  const differs = () => {
    const onVpn = running()
    return onVpn !== null && onVpn !== wanted()
  }
  const run = async () => {
    while (differs()) {
      if (await busy()) { await new Promise((resolve) => setTimeout(resolve, pollMs)); continue }
      await flush().catch(() => {})
      if (!differs()) return
      const before = running()
      await restart()
      // a restart that did not put the engine on the choice would not the next time either, without end
      if (running() === before) return
    }
  }
  return (): Promise<void> => following ??= run().finally(() => { following = null })
}
