import type { Session } from '../index';
import { type Links } from './links';
import { type WebSocketClass } from './tracker';
/**
 * The members of the engine's `Session` the swarm uses, so a session is passed as it is. `peers` is only read
 * with `relay`. `status` is what the session's owner last pumped: the swarm asks for no status and pumps no
 * alert itself.
 */
export type SwarmSession = Pick<Session, 'addPeerStream' | 'torrents' | 'infohash' | 'status' | 'isPrivate' | 'webSocketTrackers' | 'hasStreamWindow'> & Partial<Pick<Session, 'peers' | 'hangUps'>>;
export type Limits = {
    /** Remotes one torrent may be connected or connecting to. */
    torrentPeers: number;
    sessionPeers: number;
    /** Connections open or pending in the session, offers nobody answered yet included. */
    connections: number;
    /** Connections made in a minute. */
    perMinute: number;
};
export declare const LIMITS: Limits;
export type WebtorrentPeersOptions = {
    links: Links;
    /** The platform's WebSocket, or one with its shape that goes through the relay. */
    WebSocket: WebSocketClass;
    /**
     * Announced beside a torrent's own, for every torrent but a private one. A magnet whose metadata has not said
     * yet waits for it with `relay`. Without, where only a WebRTC peer can bring the metadata, it is announced to
     * these too, and they are told `stopped` if it says private. None unless given.
     */
    trackers?: readonly string[];
    limits?: Partial<Limits>;
    /**
     * The session also has ordinary peers: a channel whose remote address is one of theirs, or was earlier in
     * the session, is closed. Their addresses are read from `session.peers` and kept in memory only.
     */
    relay?: boolean;
};
export type TrackerState = {
    url: string;
    connected: boolean;
    /** The tracker's last counts for the torrent, this session included. Null before its first answer. */
    seeders: number | null;
    leechers: number | null;
    answeredAt: number | null;
    /** The tracker's own words when it refused the last announce. Text from the network. */
    failure: string | null;
};
export type TorrentPeers = {
    handle: number;
    trackers: TrackerState[];
    /** Connections not open yet, offers nobody answered included. */
    pending: number;
    open: number;
    lastPeerAt: number | null;
    /**
     * Remotes whose channel opened and ended without a byte from them, in the last ten minutes: peers that will
     * not talk to this address, which is not the same as nobody being there.
     */
    silent: number;
};
export type Snapshot = {
    /** Running torrents only. */
    torrents: TorrentPeers[];
    /** Tracker messages that did not validate. */
    dropped: number;
    /**
     * Connections the WebRTC class would not make. It had no slot then, which is no error: nothing more is asked
     * of it until the next announce, and that one tries again.
     */
    unmade: number;
};
export type WebtorrentPeers = {
    /** Says `stopped` to every tracker and closes every connection and socket. */
    close(): void;
    /**
     * Reads the session now, where the swarm would at its next second: for a caller that has just pumped the
     * session's status, or removed a torrent, and wants that acted on at once.
     */
    refresh(): void;
    snapshot(): Snapshot;
    /** Called after the snapshot changed, at most once a task. */
    onchange: (() => void) | null;
};
/**
 * Finds WebRTC peers for every running torrent of a session through WebSocket trackers, and hands each open
 * data channel to libtorrent as a peer.
 *
 * It contacts the trackers it is given and the ones a torrent names, and nothing else. It makes no connection
 * for a swarm the tracker reports empty, none from a seeding torrent but as it joins, and none for a torrent
 * that is not running. It keeps announcing at the tracker's interval for as long as a torrent runs, so
 * `snapshot()` can say that nobody was found yet without that being final.
 */
export declare const webtorrentPeers: (session: SwarmSession, options: WebtorrentPeersOptions) => WebtorrentPeers;
