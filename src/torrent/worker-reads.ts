import type { Session } from 'libtorrent-wasm'
import { session, handles, byHandle, post, pumpAlerts, TORRENT_REMOVED, TORRENT_PAUSED, readsByHandle, waitedOn, viewers } from './worker-state'
import type { Message } from './worker-state'
import { hasBytes, partialLen, missingPieces } from './worker-pieces'
import { isUserPaused, isCacheIdle, clearStopReason, wake } from './worker-control'
import { closing } from './worker-peers'
import { resumeFromPolicy } from './worker-seeding'
import { lastReadAt } from './worker-space'
import { wokenByRead, activeViewers, planPastFirstRead, applyViewing, anchorSequential } from './worker-viewing'
import { postState } from './worker-report'

// short, so a plan that starved a read is rewritten quickly; the longest read, (18 + 20) attempts, stays under the
// caller's 240 s in client.ts
const READ_ATTEMPT_MS = 6_000
const READ_ATTEMPTS = 18
// attempts that end while the engine's sockets are being reopened, not counted in READ_ATTEMPTS
const READ_RECONNECTING_ATTEMPTS = 20
const healing = (s: Session) => s.reachable().listeners?.some((l) => l.healing) === true
// how many of a stalled read's missing pieces are taken back from their peers per attempt, a bound for small pieces
const CANCEL_PER_STALL = 16

/**
 * The engine is pumped this often while a read waits on pieces or a player on a file list, as both arrive only with a
 * pump: a film already on the device played its first frame 452 ms after the add, 1,176 ms with the 500 ms pass alone
 * (medians, n=12, 2026-11-14). The WebRTC swarm needs no refresh here, as the 500 ms pass does it.
 */
const FAST_PUMP_MS = 50
let fastPump: ReturnType<typeof setInterval> | undefined
export const pumpWhileWaiting = () => {
  fastPump ??= setInterval(() => {
    const live = session
    const unlisted = [...viewers.keys()].filter((h) => activeViewers(h).length && !live?.files(h))
    const reading = [...readsByHandle.keys()].filter(waitedOn)
    if (!live || closing || (!unlisted.length && !reading.length)) {
      clearInterval(fastPump)
      fastPump = undefined
      return
    }
    for (const h of reading) live.postStatus(h)
    // a status is answered inside a tick, and with no socket traffic the engine's own next tick is up to 250 ms away
    live.tick()
    pumpAlerts(live)
    const listed = unlisted.filter((h) => live.files(h))
    // planned here rather than on the next pass, or a seeder already sending is asked for pieces at random until then
    for (const h of listed) applyViewing(h)
    planPastFirstRead()
    if (listed.length) postState()
  }, FAST_PUMP_MS)
}

// a queued resume or force-start, and any watch after it on that handle, which an unqueued `read` must wait behind
export const resumingCommands = byHandle<Promise<void>>()
// reads waiting on `resumingCommands`, so `cancel-read` can drop them before they are in `readsByHandle`
const waitingReads = new Set<number>()

export const read = async (session: Session, m: Message) => {
  if (resumingCommands.has(m.handle)) {
    waitingReads.add(m.id)
    try {
      while (resumingCommands.has(m.handle)) {
        const resuming = resumingCommands.get(m.handle)
        if (resuming) await resuming
      }
      if (!waitingReads.has(m.id)) return
    } finally {
      waitingReads.delete(m.id)
    }
  }
  // the engine reuses a handle number for the same infohash, so a read after an eviction would join the next add
  if (!handles.includes(m.handle)) {
    post({ type: 'read-error', id: m.id, error: TORRENT_REMOVED })
    return
  }
  // Wanting bytes the disk lacks puts a torrent back to work, whoever reads. A read of bytes on disk leaves a
  // parked one parked: the library's pictures and its Save woke every one, and a 276 MB film downloaded its last 56
  // MB (swarm rig, 2026-11-14).
  if (m.prioritize !== false && !hasBytes(m.handle, m.fileIndex, m.offset, m.len)) {
    if (isCacheIdle(m.handle)) wokenByRead.add(m.handle)
    wake(m.handle)
    if (clearStopReason(m.handle, 'seed-policy')) resumeFromPolicy(m.handle)
  }
  if (!m.viewer) lastReadAt.set(m.handle, Date.now())
  if (isUserPaused(m.handle) && !hasBytes(m.handle, m.fileIndex, m.offset, m.len)) {
    post({ type: 'read-error', id: m.id, error: TORRENT_PAUSED })
    return
  }
  if (m.prioritize !== false) anchorSequential(m.viewer, m.handle, m.fileIndex, m.offset, m.len)
  else if (!hasBytes(m.handle, m.fileIndex, m.offset, m.len)) {
    post({ type: 'read-error', id: m.id, error: 'not downloaded' })
    return
  }
  let inFlight = readsByHandle.get(m.handle)
  if (!inFlight) readsByHandle.set(m.handle, inFlight = new Map())
  inFlight.set(m.id, { fileIndex: m.fileIndex, offset: m.offset, len: m.len, viewer: m.viewer })
  pumpWhileWaiting()
  try {
    let reconnecting = 0
    for (let attempt = 0; ; attempt++) {
      // a partial read waits on its first missing piece alone, and taking back the rest would interrupt the next
      const len = m.partial ? partialLen(m.handle, m.fileIndex, m.offset, m.len) : m.len
      try {
        // No deadline for a bulk reader: the default of 0 marks the dozens of pieces of an 8 MiB read as due now,
        // and libtorrent asks several peers for each (879 MB wasted of a 1446 MB torrent, 148 MB without). A player
        // keeps it, as a duplicate that arrives in time is worth it there.
        const bulk = m.viewer ? viewers.get(m.handle)?.get(m.viewer)?.bulk === true : false
        const data = await session.read(m.handle, m.fileIndex, m.offset, len, {
          timeoutMs: READ_ATTEMPT_MS,
          ...(bulk ? { deadlineMs: null } : {}),
        })
        // failReads may have answered this id already while it was parked on pieces
        if (!inFlight.has(m.id)) return
        post({ type: 'read-result', id: m.id, data }, [data.buffer])
        return
      } catch (err) {
        if (!inFlight.has(m.id)) return
        if (!/did not arrive/.test(String(err))) throw err
        if (m.viewer && !viewers.get(m.handle)?.has(m.viewer)) throw err
        // a relay outage stops every piece at once, and the readout already says Reconnecting
        if (healing(session) && reconnecting < READ_RECONNECTING_ATTEMPTS) reconnecting++
        else if (attempt + 1 - reconnecting >= READ_ATTEMPTS) throw err
        const missing = missingPieces(m.handle, m.fileIndex, m.offset, len)
        post({
          type: 'read-stalled',
          id: m.id, handle: m.handle, fileIndex: m.fileIndex, offset: m.offset, len,
          waitedMs: (attempt + 1) * READ_ATTEMPT_MS,
          missing,
          cancelled: Math.min(missing.length, CANCEL_PER_STALL),
          downloadRate: session.status(m.handle)?.downloadRate ?? null,
          numPeers: session.status(m.handle)?.numPeers ?? null,
        })
        // Nothing else takes the blocking pieces back from their peers. libtorrent's rescue of a late piece waits
        // for `m_average_piece_time > 0`, so for one deadlined piece to complete, and is inert for a file's first
        // ones. `cancel_non_critical` skips pieces with a deadline, and the sequential walk skips `top_priority`
        // ones, which a deadline makes them. Only outstanding requests are dropped, never a received block.
        for (const piece of missing.slice(0, CANCEL_PER_STALL)) {
          session.cancelPieceRequests(m.handle, piece)
        }
        // the current playhead, as a stalled index probe or an old read must not undo a seek
        const claim = m.viewer ? viewers.get(m.handle)?.get(m.viewer) : undefined
        if (m.prioritize !== false && m.viewer && claim && !claim.held) {
          applyViewing(m.handle)
        }
      }
    }
  // the check keeps a torrent given up mid-read from leaving an entry behind
  } finally { inFlight.delete(m.id); if (!m.viewer && handles.includes(m.handle)) lastReadAt.set(m.handle, Date.now()) }
}

export const cancelRead = (m: Message) => {
  waitingReads.delete(m.id)
  // Dropping the id is what stops the read: its loop looks for it after every attempt. Left to run, a stalled read
  // anchors its viewer again, which makes a page's held claim active and goes on downloading a cancelled file.
  const inFlight = readsByHandle.get(m.handle)
  if (inFlight) {
    inFlight.delete(m.id)
    if (!inFlight.size) readsByHandle.delete(m.handle)
  }
}
