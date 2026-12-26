import type { LtModuleFactory, LtModule, FknHost, PeerStreamSocket, PreboundSockets, StorageBackend } from './types';
export type { PeerStreamSocket } from './types';
export interface SessionOptions {
    /** @fkn/lib's net module (@fkn/lib/net) */
    net: any;
    /** @fkn/lib's dgram module (@fkn/lib/dgram) */
    dgram: any;
    /**
     * Resolves the names the engine looks up (trackers, web seeds, the DHT's bootstrap nodes).
     * Without one the engine asks 1.1.1.1 over HTTPS, from the page's own network.
     */
    dnsLookup?: FknHost['dnsLookup'];
    /** Disk backend - defaults to a no-op (download but discard). Streaming
     *  `read()` requires a backend that can read back (e.g. OPFSStorage). */
    storage?: StorageBackend;
    /** Override the WASM module factory (testing) */
    moduleFactory?: LtModuleFactory;
    /** Fallback tick interval in ms - used when nothing else pumps */
    tickIntervalMs?: number;
    /** Per-socket uTP receive buffer capacity in bytes - defaults to 1 MiB */
    utpReceiveBufferBytes?: number;
    /** Print the transport and tick traces. Off by default: on an ordinary download they
     *  run to several hundred console lines a minute, which is useful while working on the
     *  transport and noise everywhere else. */
    debug?: boolean;
    /**
     * Reserve a real listen port before starting the session, so the port the engine announces is one
     * peers can actually reach. On by default; it costs two relay round trips, overlapped with the
     * WASM load. Set false to skip the round trips: the port the UDP socket is granted is announced
     * once it is known, and inbound TCP stays dark.
     */
    reserveListenPort?: boolean;
    /**
     * Join the DHT. Defaults to true, which is what a real client wants: it is how a magnet
     * with no live tracker finds anyone at all.
     *
     * Pass false for a closed swarm whose peers are all known up front (a local test rig).
     * Leaving it on there is not merely untidy: the session announces the infohash publicly
     * and gets real peers back for it, so the measurement includes strangers who do not have
     * the data, along with their latency and their variance.
     */
    enableDht?: boolean;
    /** Additional PEM-encoded CA certificate(s) trusted alongside the embedded root CA bundle for HTTPS trackers. */
    extraCaPem?: string;
    /**
     * Session-wide transfer ceilings in bytes per second, 0 or absent meaning no ceiling.
     *
     * Given here rather than set after construction so a stored preference is in force before the
     * first torrent is added. {@link Session.setRateLimits} changes them later.
     */
    rateLimits?: RateLimits;
}
/** Session-wide transfer ceilings. Every field is optional and an absent one is left unchanged. */
export interface RateLimits {
    /** Bytes per second, 0 for unlimited. */
    download?: number;
    /** Bytes per second, 0 for unlimited. */
    upload?: number;
    /**
     * Whether the ceilings reach peers on a private address, defaulting to TRUE, which is the
     * opposite of libtorrent's own default.
     *
     * libtorrent exempts 10/8, 172.16/12, 192.168/16, 127/8, link-local and ::1 from session limits,
     * on the reasoning that a desktop client has no reason to throttle a machine in the same building.
     * This engine reaches peers through a relay and has no LAN swarm, so the exemption can only
     * produce a ceiling that silently does not hold. Measured against a loopback swarm: with
     * libtorrent's default a 1 MB/s session ceiling transferred at 7.46 MB/s, while a per-torrent
     * ceiling on the same swarm held, because that one is not routed through the peer class filter.
     *
     * Set false to get libtorrent's behaviour back.
     */
    limitLocalPeers?: boolean;
}
export declare const TORRENT_STATE: {
    readonly checkingFiles: 1;
    readonly downloadingMetadata: 2;
    readonly downloading: 3;
    readonly finished: 4;
    readonly seeding: 5;
    readonly checkingResumeData: 7;
};
export interface TorrentStatus {
    state: number;
    progress: number;
    totalDone: number;
    totalWanted: number;
    /**
     * Bytes held of what is wanted. `totalDone` also counts a file that is held and skipped, so what
     * is still to come is `totalWanted - totalWantedDone`, never `totalWanted - totalDone`.
     */
    totalWantedDone: number;
    downloadRate: number;
    uploadRate: number;
    numPeers: number;
    numSeeds: number;
    numPiecesTotal: number;
    numPiecesHave: number;
    hasMetadata: boolean;
    paused: boolean;
    /**
     * Still in libtorrent's own rotation. It stops whatever sits past active_downloads /
     * active_seeds and starts it again once a slot frees, so a paused torrent that is still
     * auto-managed and has no error is queued, not broken. The flag survives an error, so
     * read it together with `errorCode` rather than on its own.
     */
    autoManaged: boolean;
    /** Whether libtorrent's sequential_download flag is currently set on this torrent. */
    sequential: boolean;
    /**
     * The torrent's whole flag word, as libtorrent's own bits. Read it through {@link TORRENT_FLAG}.
     *
     * `paused`, `autoManaged` and `sequential` above are three of these bits decoded for the callers
     * that already read them; they come from this same value and cannot disagree with it. A UI
     * drawing a control per flag should read THIS, so that what it shows is the torrent's state
     * rather than a memory of what it last asked for.
     */
    flags: number;
    /** Position in the download queue, or -1 for a seeding or finished torrent. */
    queuePosition: number;
    /**
     * Bytes moved for this torrent across EVERY session, which is what a ratio must be computed
     * from. It survives a restart only because it rides the resume data, so a torrent re-added
     * without its resume blob starts from zero, honestly.
     */
    allTimeDownload: number;
    allTimeUpload: number;
    /** Bytes moved since this session started, protocol overhead included. */
    sessionDownload: number;
    sessionUpload: number;
    /** The same, payload only: the difference from the pair above is protocol chatter. */
    sessionPayloadDownload: number;
    sessionPayloadUpload: number;
    /** Bytes that arrived and could not be used: failed hash checks plus data we already had. */
    wasted: number;
    /** Seeders and leechers in the whole SWARM per the tracker, or -1 before one has answered. */
    swarmSeeds: number;
    swarmPeers: number;
    /** Open connections, and the cap this session allows. */
    numConnections: number;
    connectionsLimit: number;
    /**
     * How many complete copies the peers we can see add up to, fractionally. Below 1 means no
     * combination of the peers currently reachable holds the whole torrent.
     */
    availability: number;
    /** Seconds this torrent has been running, and of those, seconds with every piece it wants. */
    activeSeconds: number;
    seedingSeconds: number;
    /** Unix seconds, or 0 for something that has not happened. */
    addedAt: number;
    completedAt: number;
    lastSeenComplete: number;
    /** Whether anyone has ever dialled IN to this torrent. */
    hadIncoming: boolean;
    /** Where the engine is writing it. */
    savePath: string;
    /** libtorrent's error_code value for this torrent, 0 when it has no error. */
    errorCode: number;
    /** The matching message, empty when there is no error. */
    error: string;
}
export interface FileEntry {
    path: string;
    size: number;
    /** absolute byte offset of this file within the concatenated torrent payload */
    offset: number;
    /**
     * A PAD FILE: zeroes a v2 or hybrid torrent inserts to push the next file onto a piece boundary.
     *
     * Present in this list, and it has to be: reads are served by INDEX, so dropping one here would
     * shift every file after it. It is not the person's data though, so it belongs in no file list
     * they see, no size total, no copy into their folder and no archive. Skip it, do not filter it.
     */
    pad: boolean;
}
export interface TorrentFiles {
    storageIndex: number;
    pieceLength: number;
    numPieces: number;
    /** Every byte the pieces cover, PADS INCLUDED. This is the geometry, not the content. */
    totalSize: number;
    /**
     * What the person's own files add up to, pads excluded. The same as `totalSize` for a v1 torrent.
     *
     * Computed here rather than left to each caller, because a caller that summed `files` itself would
     * be right until the first hybrid torrent and then quietly report a size nobody recognises: the
     * padding on a pack of small files is easily a tenth of it.
     */
    contentSize: number;
    files: FileEntry[];
}
export interface PieceBitfield {
    /** MSB-first packed have-set: piece p is set iff (pieces[p>>3] & (0x80 >> (p&7))) */
    pieces: Uint8Array;
    numPieces: number;
    pieceLength: number;
    /** total torrent payload size, for byte↔piece mapping */
    length: number;
}
export interface Alert {
    type: number;
    /**
     * libtorrent's own text, unchanged. It names a peer by its address, so it names a `webrtc` peer
     * by the address {@link Session.addPeerStream} made up for it, which {@link PeerInfo.endpoint}
     * hides: an address in 100.64.0.0/10 here is nobody's, and is not to be shown as a peer's.
     */
    message: string;
}
/** One inbound connection, as libtorrent saw it arrive. */
export interface InboundPeer {
    /** "1.2.3.4:5678", exactly as libtorrent printed it. */
    endpoint: string;
    /** Lowercased socket type: "tcp", "utp", "socks5", "http". */
    transport: string;
    /** Date.now() at the pump that observed it. */
    at: number;
}
/**
 * Whether anyone can reach this session, derived from alerts rather than from a new binding.
 *
 * Every field here comes from alerts libtorrent already posts under categories already enabled
 * (wrapper.cpp:326-330), so nothing in the wasm had to change to expose it. It exists because
 * "is inbound working" was previously unanswerable: the alert stream carried the answer and every
 * caller drained it and threw it away.
 */
/**
 * The live state of one socket the engine receives on, read straight off the shim's fd table.
 *
 * This is the only part of {@link Reachability} that is not history. Everything else accumulates
 * from alerts and stays true forever; these fields describe the sockets as they are at the instant
 * they were read, so a dropped tunnel shows up here and nowhere else.
 */
export interface ListenerHealth {
    transport: 'tcp' | 'udp';
    /** The port this socket holds right now, or null while nothing is bound. */
    port: number | null;
    /** Whether it is bound and able to receive. */
    up: boolean;
    /** Whether a replacement is scheduled, after the socket under it went away. */
    healing: boolean;
    /** On the tcp entry: inbound TCP needs a signed-in account, asked again every minute. UDP and outbound are unaffected. */
    authRequired?: boolean;
    /** Reopen attempts since the last healthy bind; zero on a socket that has never dropped. */
    attempts: number;
}
export interface Reachability {
    /** Socket type to the endpoint libtorrent believes it is listening on, e.g. { tcp: "0.0.0.0:6882" }. */
    listening: Record<string, string>;
    /** Listen failures, as their alert messages. Non-empty means the acceptor never came up. */
    listenFailed: string[];
    /** How many peers have dialled in since the session started. */
    inbound: number;
    /** The same count split by transport, which is what separates a working uTP path from a working TCP one. */
    inboundByTransport: Record<string, number>;
    /** The most recent inbound connection, or null if nobody has ever dialled in. */
    lastInbound: InboundPeer | null;
    /**
     * The port announced to trackers and the DHT, or null while there is none. It starts as the port
     * reserved on the relay for this session, on both TCP and UDP, or without a reservation as the one
     * the udp socket is granted later, and follows that socket when a reopen lands it on another
     * number. It is distinct from `listening`, which only reports what libtorrent believes, and from
     * `listeners`, which reports what is actually bound.
     */
    port: number | null;
    /**
     * Every socket the engine is currently receiving on. Empty when the module exposes no shim, which
     * is the case for the stub modules the unit tests build sessions from.
     */
    listeners: ListenerHealth[];
    /**
     * Whether `port` is a number anyone can still reach: some live socket is holding it.
     *
     * False covers two situations that look the same from outside, and `listeners` is what separates
     * them: no port was granted yet (`port` null), or the tunnel under the sockets dropped and they
     * are healing (`healing` set). Neither should be reported to a user as a working inbound port.
     */
    portOpen: boolean;
}
/**
 * libtorrent's own peer flag bits, from peer_info.hpp:113-213. Named here rather than decoded in
 * C++ so the wire stays one integer and a flag added later costs nothing on the engine side.
 */
export declare const PEER_FLAG: {
    readonly interesting: number;
    readonly choked: number;
    readonly remoteInterested: number;
    readonly remoteChoked: number;
    readonly supportsExtensions: number;
    /** We opened the connection. Its absence is what makes a peer an inbound one. */
    readonly localConnection: number;
    readonly handshake: number;
    readonly connecting: number;
    readonly onParole: number;
    readonly seed: number;
    readonly optimisticUnchoke: number;
    readonly snubbed: number;
    readonly uploadOnly: number;
    readonly endgameMode: number;
    readonly holepunched: number;
    readonly i2pSocket: number;
    readonly utpSocket: number;
    readonly sslSocket: number;
    readonly rc4Encrypted: number;
    readonly plaintextEncrypted: number;
};
/**
 * libtorrent's per-torrent flags, from torrent_flags.hpp:66-306.
 *
 * Only the ones worth acting on from outside the engine are named. The deprecated resume-data bits
 * (14 to 18) are omitted because they do nothing under this build, and `i2p_torrent` because there
 * is no i2p here.
 *
 * The negative sense of the discovery bits is libtorrent's, not a choice made here: DHT, LSD and
 * PEX are ON unless the flag is set. A UI showing "find peers with the DHT" is showing the
 * INVERSE of `disableDht`, and getting that backwards silently turns a privacy control into its
 * opposite.
 */
export declare const TORRENT_FLAG: {
    /** Assume every file is already complete and skip hashing. Wrong once and the torrent is a liar. */
    readonly seedMode: number;
    /** Upload only: keep serving what we have and request nothing. */
    readonly uploadMode: number;
    readonly shareMode: number;
    readonly applyIpFilter: number;
    readonly paused: number;
    readonly autoManaged: number;
    readonly duplicateIsError: number;
    readonly updateSubscribe: number;
    /** Seed to one peer at a time until the swarm has a full copy. Only meaningful while seeding. */
    readonly superSeeding: number;
    /** Pieces in file order rather than rarest first, which is what streaming needs. */
    readonly sequentialDownload: number;
    readonly stopWhenReady: number;
    readonly overrideTrackers: number;
    readonly overrideWebSeeds: number;
    readonly needSaveResume: number;
    /** Set to STOP using the DHT for this torrent. */
    readonly disableDht: number;
    /** Set to STOP using local peer discovery. Inert here: the session disables LSD outright. */
    readonly disableLsd: number;
    /** Set to STOP exchanging peers with other peers. */
    readonly disablePex: number;
    readonly noVerifyFiles: number;
    readonly defaultDontDownload: number;
    /**
     * Keep the peers that only upload when every wanted piece is here, and let them keep us. Without it
     * a torrent loses its seeds in that moment, though it may want more a second later, as one that is
     * watched does. It is no part of the resume data, and a complete torrent closes such peers anyway.
     */
    readonly stayConnected: number;
};
/** Where a torrent sits in libtorrent's queue can be moved by one step or to either end. */
export declare const QUEUE_MOVE: {
    readonly top: 0;
    readonly up: 1;
    readonly down: 2;
    readonly bottom: 3;
};
export type QueueMove = keyof typeof QUEUE_MOVE;
/** Where we learned about a peer. peer_info.hpp:220-237. */
export declare const PEER_SOURCE: {
    readonly tracker: number;
    readonly dht: number;
    readonly pex: number;
    readonly lsd: number;
    readonly resumeData: number;
    /** The peer dialled us. */
    readonly incoming: number;
};
export interface PeerInfo {
    /**
     * `address:port`, with an IPv6 address in brackets. For a `webrtc` peer, whose address the engine
     * made up, it is not an address: `webrtc:` and a number no other peer of the session has.
     */
    endpoint: string;
    /**
     * What carries the connection. `webrtc` is a peer handed over through {@link Session.addPeerStream}:
     * one the engine dialled inside 100.64.0.0/10. A peer that dialled in from there is `tcp` or `utp`.
     */
    transport: 'tcp' | 'utp' | 'webrtc';
    /** Whatever the remote client calls itself. Arbitrary text from the network: never trust it. */
    client: string;
    /** libtorrent's peer_flags_t. Read it through {@link PEER_FLAG}. */
    flags: number;
    /** libtorrent's peer_source_flags_t. Read it through {@link PEER_SOURCE}. */
    source: number;
    /** 0 standard bittorrent, 1 web seed, 2 http seed. */
    connectionType: number;
    downloadRate: number;
    uploadRate: number;
    payloadDownloadRate: number;
    payloadUploadRate: number;
    totalDownload: number;
    totalUpload: number;
    /** How much of the torrent this peer has, in [0, 1]. */
    progress: number;
    /** Round trip time in milliseconds, or 0 before it has been measured. */
    rtt: number;
    /** Pieces this peer has. */
    numPieces: number;
    /** Blocks we have asked this peer for and not yet received. */
    requestsInFlight: number;
    /** Failed connection attempts to this peer. */
    failCount: number;
}
export interface TrackerInfo {
    url: string;
    /** The tracker's own words when it last said something, or the last transport error. */
    message: string;
    /** Trackers in tier 0 are tried first; a later tier is only used if the ones before it fail. */
    tier: number;
    /**
     * Consecutive failures, or -1 until this tracker has answered or failed. The distinction matters:
     * zero failures on a tracker that has never answered is not the same as a working one.
     */
    fails: number;
    /** An announce is in flight right now. */
    updating: boolean;
    verified: boolean;
    /** Seconds until the next announce, or -1 when none is scheduled. */
    nextAnnounceIn: number;
    /** Seeders, leechers and completed downloads from the last scrape; -1 when never scraped. */
    seeders: number;
    leechers: number;
    downloaded: number;
}
/** libtorrent download priorities. Anything above 7 truncates into a 3-bit field, and 8 would
 *  land as 0, i.e. never download, so stay on these values. */
export declare const PRIORITY: {
    /** never download this piece */
    readonly skip: 0;
    /** below default: picked only once nothing else is available */
    readonly low: 1;
    /** the default every piece starts at */
    readonly normal: 4;
    /** top priority. Note this expresses no ORDER, see setStreamWindow. */
    readonly top: 7;
};
/** One reader's position in the torrent: which file it is playing, and the byte offset it is at. */
export interface StreamClaim {
    fileIndex: number;
    /** byte offset within the file that playback has reached */
    offset: number;
}
export interface StreamWindowOptions {
    /**
     * How many pieces at the head of each claim are promoted to top priority and given a deadline,
     * which is the order they are asked for in. Default 12. With `deadlines: false` they come in
     * random order, so keep it small then.
     */
    windowPieces?: number;
    /**
     * Milliseconds between consecutive deadlines across the window. Default 1000, which is a
     * placeholder: the honest value is `pieceLength / playbackBytesPerSecond * 1000`, and only the
     * caller knows the bitrate. For small pieces the default authorizes falling behind real time.
     */
    deadlineStepMs?: number;
    /** Priority for the rest of a claimed file. Default 4 (normal). Note that under sequential mode
     *  only 0 and "not 0" really change picking, so 1 and 4 behave the same here. */
    claimedPriority?: number;
    /**
     * Priority for pieces in no claimed file. Default 4 (normal); 0 skips them entirely.
     * On a multi-file torrent 0 is usually what you want: sequential mode's cursor sits at the first
     * piece the torrent does not have, so with everything at 4 the spare capacity beyond the window
     * goes to the FIRST file in the torrent rather than the one being watched. Skipping is what moves
     * the cursor. It also shrinks totalWanted, so progress and the finished state then describe the
     * selection rather than the whole torrent.
     */
    unclaimedPriority?: number;
    /**
     * Piece ranges, `start` inclusive and `end` exclusive, outside which a claimed file's pieces get
     * `unclaimedPriority` too, for a caller that keeps only part of a file. The window at each claim's
     * head is planned wherever it falls. Pair it with `unclaimedPriority: PRIORITY.skip`.
     */
    keep?: ReadonlyArray<{
        start: number;
        end: number;
    }>;
    /** Also set the torrent's sequential_download flag. Default true. */
    sequential?: boolean;
    /**
     * Give the window pieces deadlines. Default true, which is what playback wants and what a BULK
     * TRANSFER must not have.
     *
     * A deadline opts the piece into libtorrent's time-critical machinery, whose whole job is to beat
     * the clock by asking a second peer for a block that would come too late
     * (`request_time_critical_pieces`). The copy that loses that race is counted redundant and
     * thrown away. For a player that is a good trade: a duplicated block costs bandwidth and buys a
     * frame that arrives on time. For a save to disk there is no frame and no clock, so it is pure
     * waste, and on a metered relay the user pays for it twice.
     *
     * MEASURED 2026-09-02 on a 1446 MB single-file torrent over the FKN relay, driving Ripple's
     * download page, which reads the file in 8 MiB chunks and re-anchors the window on each:
     *
     *   deadlines on  (shipped)   2325 MB fetched, 879 MB wasted, 1.617x the payload
     *   read deadlines off        1594 MB fetched, 148 MB wasted, 1.102x
     *   both off                  1454 MB fetched,   8 MB wasted, 1.011x
     *
     * 1.011x is exactly what the same torrent costs added to the library with no window at all, so
     * turning deadlines off costs the export nothing and removes the entire overhead. Pair it with
     * `deadlineMs: null` on the reads that drive it; either alone leaves most or some of the waste.
     */
    deadlines?: boolean;
}
export interface ReadOptions {
    /** Reject if the covering pieces have not arrived in this many ms. Default 60000; 0 waits forever. */
    timeoutMs?: number;
    /** Abort the wait early. The deadlines this read placed are retired with it. */
    signal?: AbortSignal;
    /**
     * Deadline in ms handed to libtorrent for the covering pieces, default 0 (most urgent).
     * Pass null to leave deadlines untouched, for a caller that manages its own ladder through
     * setStreamWindow and does not want a scattered read reordering it.
     */
    deadlineMs?: number | null;
}
export declare class Session {
    private mod;
    private storage;
    private destroyed;
    private fallbackTimer?;
    private filesByHandle;
    private bitfieldByHandle;
    private statusByHandle;
    private pieceWaiters;
    private resumeWaiters;
    private peersByHandle;
    private trackersByHandle;
    private peerWaiters;
    private trackerWaiters;
    private priosByHandle;
    private deadlineRefs;
    private textAlerts;
    private streams;
    private nextStream;
    private handles;
    private hungUp;
    private windows;
    private reachability;
    constructor(mod: LtModule, options: SessionOptions);
    addMagnet(magnet: string, savePath?: string): number;
    addTorrentFile(buffer: Uint8Array, savePath?: string): number;
    addTorrentWithResume(resume: Uint8Array, savePath?: string): number;
    private added;
    /**
     * The handle of every torrent the session holds: each one an add returned, until it is removed.
     *
     * A handle is listed from the call that added it, which is before the engine can say anything
     * about the torrent: {@link status} and {@link infohash} answer null until alerts were pumped.
     * A command takes it from that call on, and runs behind the add.
     */
    torrents(): number[];
    /**
     * Remove a torrent, and with `deleteFiles` its files, on the next tick. That holds from the add
     * that returned the handle, before any alert was pumped, and an add of the same torrent asked for
     * after it then stands. A save still waiting for its answer is refused. False when the engine
     * never gave this handle out.
     */
    removeTorrent(handle: number, deleteFiles?: boolean): boolean;
    /**
     * How often a pause or a check closed all connections of the torrent. Either can be over before anybody looks at the
     * status again. libtorrent dials its own peers after it, and what hands peers to {@link addPeerStream} finds them again
     * once this has grown.
     */
    hangUps(handle: number): number;
    private hangUp;
    pauseTorrent(handle: number): void;
    resumeTorrent(handle: number): void;
    /**
     * Re-verify every piece against the bytes on disk, for when the files and the recorded
     * have-set have drifted apart. The torrent forgets what it has first, so any saved
     * resume blob for it is stale from this point and should be discarded. It reports
     * through the usual status updates, with `state` at checkingResumeData then
     * checkingFiles and `progress` tracking the check rather than the download. A paused or
     * errored torrent cannot be scheduled for a check, so this clears both.
     */
    forceRecheck(handle: number): void;
    /**
     * The torrent's resume data, for {@link addTorrentWithResume}. Answered from the add that returned
     * the handle on, and only while something pumps alerts. Rejected at once for a handle this session
     * does not hold, and after `timeoutMs` when no answer came.
     */
    saveResumeData(handle: number, timeoutMs?: number): Promise<Uint8Array>;
    /**
     * Give libtorrent an open byte stream to a remote peer of this torrent, whatever carries it.
     *
     * The stream gets an address of its own in 100.64.0.0/10, port 6881, and libtorrent is told to
     * dial it. The dial never leaves the engine: the socket shim answers it with `socket`, usually
     * within a second. Every stream is dialled, so the engine writes its handshake without waiting
     * for the remote's, and two of these engines on one stream both do.
     *
     * `socket` is destroyed with an error when libtorrent has not dialled within 10 s (the torrent
     * is paused or queued, the session is at its connection limit), and at once when the engine does
     * not hold `handle` (removed, or added so recently that no tick has run since). So hand a stream
     * over once it is open, for a torrent that is running.
     *
     * No address is given twice before 2,097,152 have been used, and none is ever handed to the
     * host's `net` or `dgram`, written to resume data, or sent in peer exchange. A holepunch message
     * carries one only back to a peer that named it. The peer list shows such a peer as `webrtc`
     * ({@link PeerInfo.transport}); the text of an alert about it still carries the address
     * ({@link Alert.message}).
     */
    addPeerStream(handle: number, socket: PeerStreamSocket): {
        address: string;
        port: number;
    };
    private takeStream;
    private dropStream;
    /**
     * The peers currently connected for this torrent.
     *
     * Asynchronous, and not by preference: `torrent_handle::get_peer_info()` is a sync_call on an
     * io_context that only runs inside {@link tick}, so reading it from here would block the very
     * thread that has to tick for it to return. The engine posts the answer onto the alert stream
     * instead, which means THIS ONLY RESOLVES IF SOMETHING IS PUMPING ALERTS.
     *
     * A timeout resolves with the previous answer rather than rejecting, since a stale peer list is
     * worth more to a caller than an exception, and an empty one is a real answer.
     */
    peers(handle: number, timeoutMs?: number): Promise<PeerInfo[]>;
    /** The last peer list received, without asking for a new one. Empty before the first {@link peers}. */
    lastPeers(handle: number): PeerInfo[];
    /** The torrent's trackers and their state. Async for the same reason {@link peers} is. */
    trackers(handle: number, timeoutMs?: number): Promise<TrackerInfo[]>;
    /** The last tracker list received, without asking for a new one. */
    lastTrackers(handle: number): TrackerInfo[];
    /**
     * Add trackers to a torrent, running or not, as an add takes them from a magnet or a .torrent.
     * An http, https or udp one joins {@link trackers} at the end of the first tier, which for a magnet
     * is its first tracker alone, and libtorrent announces to it while none before it works. A ws or
     * wss one joins {@link webSocketTrackers} on the next tick, and a running swarm announces to it
     * from its next beat. A tracker the torrent already has changes nothing.
     *
     * Answers the urls it did not take: any that is not an http, https, udp, ws or wss url, and every
     * url for a handle the engine never gave out. A removed torrent takes them and keeps none.
     */
    addTrackers(handle: number, urls: readonly string[]): string[];
    /**
     * How many connected peers have each piece, one entry a piece, for an availability bar. Read from
     * the engine on the call. Null before {@link files} answers, and empty while libtorrent keeps no
     * count: for a torrent that has every piece, or one still checking its files.
     */
    pieceAvailability(handle: number): Uint16Array | null;
    /** How many nodes the DHT knows, 0 while it is off. Cheap enough to read every second. */
    dhtNodes(): number;
    private awaitList;
    /** Settle every waiter for this handle, and only for this handle. */
    private resolveOne;
    /** The torrent's file layout (path/size/absolute offset) + piece geometry.
     *  null until metadata + storage are ready (the torrent-ready record). */
    files(handle: number): TorrentFiles | null;
    /** The have-set bitfield + geometry, for rendering downloaded ranges. */
    bitfield(handle: number): PieceBitfield | null;
    /** Latest status (peers/speeds/progress/state). null until first state update. */
    status(handle: number): TorrentStatus | null;
    /**
     * Read a byte range of a file. Deadlines the covering pieces (which also raises them to top
     * priority), awaits them landing, then reads the exact range from the storage backend that the
     * disk write path already filled. Requires a readable storage backend (e.g. OPFSStorage).
     *
     * `len` is clamped to the end of the file, so the returned array can be shorter than asked for
     * and is empty for an offset at or past EOF. It rejects on timeout (60 s by default) rather than
     * waiting forever, and retires its own deadlines when it does.
     *
     * The wait only completes while `popAlerts()` (or `alerts()`) is being pumped: that is where a
     * state update lands and the have-bits are read. `tick()` asks for the status updates itself.
     *
     * Placing a deadline also raises the piece to top priority and un-filters it, so reading into a
     * file you set to priority 0 starts downloading that range. Pass `deadlineMs: null` to read
     * without touching priorities or deadlines at all.
     */
    read(handle: number, fileIndex: number, offset: number, len: number, opts?: ReadOptions): Promise<Uint8Array>;
    /**
     * Point the torrent at what is being played: for each reader, the file and the byte offset it has
     * reached. This is the call a streaming player wants; the primitives below are the pieces of it.
     *
     * Priority does NOT express order in libtorrent. A band of top-priority pieces is shuffled within
     * each availability bucket, and the sequential picker's in-order walk skips top-priority pieces
     * on the assumption the priority pass already took them, so painting a whole file 7 removes it
     * from the only in-order path there is. Order comes from the staggered deadlines this sets over a
     * small window, while the rest of the file stays at normal priority so the sequential cursor
     * walks it in index order.
     *
     * Call it again on every seek and as playback advances. As long as the first reader goes on, or
     * passes over pieces that are here, every request that is out stays. Once it jumps past missing
     * pieces, those for pieces outside the new window are cancelled at every peer. Each call copies a
     * full piece-count vector across the boundary, so call it on a real position change, not on every
     * read. Returns false if no claim could be resolved yet.
     */
    setStreamWindow(handle: number, claims: StreamClaim[], opts?: StreamWindowOptions): boolean;
    /**
     * Notes a torrent's window, or with none that it has gone. While anybody reads, peers have less on order. Not always: a
     * plain download from peers 600 ms away took 13 % longer with that.
     */
    private noteWindow;
    /**
     * Whether a reader at `piece` goes on from the window planned last, so that what is on order now is
     * what comes next: nothing is missing between the piece they will wait for and that window.
     */
    private goesOn;
    /**
     * Whether somebody is reading the torrent now: true from a {@link setStreamWindow} that planned
     * a window with deadlines until {@link clearStreamWindow}, {@link prioritizeRange} or a window
     * planned with `deadlines: false`, each of which replaces it, or the torrent's removal. A window
     * with no deadlines is a save, which nobody waits on. It is how anything beside the caller
     * learns of a reader.
     */
    hasStreamWindow(handle: number): boolean;
    /** Drop the streaming window: no deadlines, every piece back to normal, sequential off. */
    clearStreamWindow(handle: number): void;
    /**
     * Top-priority + deadline the pieces covering one byte range, everything else back to normal.
     * This REPLACES any active stream window: it clears every deadline and rewrites the whole map.
     * To pull in a container header or a trailing index alongside playback, use read(), which only
     * adds deadlines. For playback itself use setStreamWindow.
     */
    prioritizeRange(handle: number, fileIndex: number, offset: number, len: number): void;
    setSequential(handle: number, on: boolean): void;
    /**
     * Turn torrent flags on and off. `mask` names the bits to touch, `flags` their new value.
     *
     * One call rather than a set and an unset, because a status update landing between two calls
     * would show a combination neither of them asked for. Read the result back from
     * {@link TorrentStatus.flags} rather than assuming it: the engine refuses some combinations, and
     * `paused` in particular is also driven by its own auto-management.
     *
     * ```ts
     * // stop using the DHT for this torrent, leave everything else alone
     * session.setFlags(handle, TORRENT_FLAG.disableDht, TORRENT_FLAG.disableDht)
     * // and back on
     * session.setFlags(handle, 0, TORRENT_FLAG.disableDht)
     * ```
     */
    setFlags(handle: number, flags: number, mask: number): void;
    /** Convenience over {@link setFlags} for a single bit. */
    setFlag(handle: number, flag: number, on: boolean): void;
    /**
     * Announce to the trackers now instead of at the next interval.
     *
     * libtorrent rate limits this internally, so a caller wiring it to a button cannot turn a user's
     * impatience into a flood aimed at someone else's tracker.
     */
    forceReannounce(handle: number): void;
    /**
     * Move a torrent within libtorrent's download queue.
     *
     * Only auto-managed torrents have a queue position at all; for anything else
     * {@link TorrentStatus.queuePosition} is -1 and this does nothing worth showing.
     */
    moveInQueue(handle: number, where: QueueMove): void;
    /**
     * Session-wide transfer ceilings, in bytes per second, 0 for unlimited.
     *
     * The whole session's share, enforced through libtorrent's global peer class, so this and a
     * per-torrent limit compose rather than replace one another: a torrent gets the smaller of the
     * two, and one torrent alone can use the entire global allowance.
     *
     * Every field is optional and an omitted one is left as it was, so one direction can be changed
     * without having to know the other.
     *
     * Write-only, deliberately. `torrent_handle::download_limit()` and `session_handle::get_settings()`
     * are both sync calls into an io_context that only runs inside {@link Session.tick}, so reading a
     * limit back from JS would block the thread that has to tick for the answer to arrive. Callers keep
     * their own record of what they asked for.
     */
    setRateLimits({ download, upload, limitLocalPeers }: RateLimits): void;
    /** Bytes per second, or 0 for unlimited. Per torrent, and separate from any relay-side metering. */
    setUploadLimit(handle: number, bytesPerSecond: number): void;
    setDownloadLimit(handle: number, bytesPerSecond: number): void;
    setPieceDeadline(handle: number, piece: number, deadlineMs: number): void;
    /** Drops EVERY deadline on the torrent and leaves those pieces at priority 1, not the default 4.
     *  Re-apply priorities after calling this, never before. Deadlines held by an in-flight read()
     *  are re-placed, since that read is still waiting on them. */
    clearPieceDeadlines(handle: number): void;
    /** Retire one piece from the time-critical set, leaving the rest of the window alone. Like a
     *  clear, this also drops that piece to priority 1, so re-apply its priority afterwards. */
    resetPieceDeadline(handle: number, piece: number): void;
    /**
     * Cancel every outstanding request for a piece's blocks, so any peer may pick them up again.
     *
     * For a piece whose peers have stopped delivering it. The engine asks a second peer for a late
     * block by itself, but only one that would send it sooner. Where there is none, the only other exit
     * is a peer timeout, which is tens of seconds.
     *
     * Use it on a read that has ALREADY been waiting. Called early it throws away partial blocks from
     * a peer that was merely slow, which costs more than it saves.
     */
    cancelPieceRequests(handle: number, piece: number): boolean;
    /**
     * Stop claiming pieces whose bytes a storage is about to drop, without stopping the torrent.
     *
     * Each listed piece the engine holds becomes missing: queued upload requests for it are rejected
     * and peers that speak BEP 54 (lt_donthave) are told. A partial piece with nothing in flight loses
     * its downloaded blocks. A partial piece is left alone and counted in `busy` while a block of it is
     * requested or being written, or while it is being hashed, has passed its hash but is not flushed
     * yet, or is locked; ask again later. Set the pieces to priority 0 first, or they simply download
     * again. A torrent that has every piece ignores priorities, so there the forget itself sets the
     * listed pieces to priority 0, in {@link piecePriorities} too, puts into effect the piece priorities
     * written while it had every piece, disconnects the peers that do not speak lt_donthave so they
     * reconnect to the real bitfield, and reads finished rather than seeding; prioritize the pieces
     * again to download them back.
     *
     * Synchronous: on return the engine no longer claims the listed pieces and starts no new upload
     * read for them, and they leave {@link bitfield} at once rather than on the next state update. It
     * does not fence the storage: an upload read already started, a late block from a peer, and a
     * {@link read} whose wait already resolved can still reach those bytes. A storage that deletes them
     * must let the reads in flight finish, and make a write that arrives meanwhile wait for the
     * removal. Save the resume data before deleting: a restart from the previous blob would claim the
     * pieces again without checking them.
     *
     * Returns null, changing nothing, for a torrent that is checking or has no metadata yet, or a
     * handle the engine does not know yet.
     */
    forgetPieces(handle: number, pieces: Iterable<number>): {
        forgotten: number;
        busy: number;
    } | null;
    /**
     * Positional priority map, one byte per piece from piece 0 (0=skip, 1=low, 4=default, 7=top).
     * A short array is padded out to the torrent's piece count from what this Session last wrote
     * (or the default 4), and a long one is truncated, so libtorrent always gets exactly one byte per
     * piece: it indexes this array by absolute piece number on its deadline bookkeeping path and
     * would read past a short one. No-op before the file layout is known.
     */
    prioritizePieces(handle: number, prios: Uint8Array): void;
    /**
     * Sparse priority update: only the listed pieces change, every other piece keeps what it has.
     * Cheaper than rewriting the whole map, so this is the call for nudging a window rather than
     * replanning. Out-of-range indices are dropped. No-op before the file layout is known.
     */
    prioritizePieceList(handle: number, entries: Iterable<{
        piece: number;
        priority: number;
    }>): void;
    /**
     * Per-file priorities, one byte per file, same 0..7 encoding. This is how you skip the other
     * episodes in a pack. Send one byte for every file: libtorrent pads a short array with the
     * default 4, silently re-enabling the files you left off the end.
     *
     * Setting file priorities rewrites every piece priority to match, so any streaming window has to
     * be re-applied afterwards.
     */
    setFilePriorities(handle: number, prios: Uint8Array): void;
    /** One file's priority, leaving the others alone. Also rewrites that file's piece priorities.
     *  Works before metadata arrives; returns false if the index is out of range. */
    setFilePriority(handle: number, fileIndex: number, priority: number): boolean;
    /** The piece priorities as last written through this Session, or null if none were, or if a
     *  file-priority call has since rewritten them out from under us. Reading them back out of
     *  libtorrent is not possible here: its getter is a synchronous call on an io_context that only
     *  runs while JS ticks, so it would deadlock. */
    piecePriorities(handle: number): Uint8Array | null;
    private retainDeadlines;
    private releaseDeadlines;
    private reissueReadDeadlines;
    /** Ask the engine to post a fresh status update (→ state_update record). */
    postStatus(handle: number): void;
    /**
     * The torrent's identity as hex: 40 characters for v1 or a hybrid, 64 for a v2-only torrent.
     *
     * SIXTY-FIVE BYTES, not 41. `to_hex` writes twice the hash length plus a NUL, so a 32-byte v2 hash
     * needs 65, and the 41 this used to allocate was overrun by 24 bytes on every call for a torrent
     * carrying a v2 hash.
     */
    infohash(handle: number): string | null;
    /** The v2 hash, for a hybrid or v2 torrent. Null for a v1-only one, which has none. */
    infohashV2(handle: number): string | null;
    /**
     * The `ws` and `wss` trackers the torrent names, as written, each once: the ones libtorrent has
     * no use for, so {@link trackers} never lists them and the engine never contacts them. They are
     * for a caller that announces to them itself (`libtorrent-wasm/webtorrent`).
     *
     * Read from what the torrent was added from, so the list is there when the add returns. Resume
     * data from {@link saveResumeData} carries it, and a torrent added from that names them again.
     */
    webSocketTrackers(handle: number): string[];
    /**
     * Whether the torrent's metadata marks it private (BEP 27): its peers are to come from its own
     * trackers and nowhere else. Undefined while the engine has no metadata to ask, which is every
     * magnet until a peer has sent it, and every torrent until its add alert was pumped.
     */
    isPrivate(handle: number): boolean | undefined;
    private readHash;
    private hasPieces;
    private awaitPieces;
    private resolvePieceWaiters;
    private failPieceWaiters;
    popAlerts(): Alert[];
    private drainAlerts;
    /**
     * Whether anything can reach this session. Read it, do not poll a socket for it.
     *
     * Updated as a side effect of popAlerts, so a caller that pumps alerts gets this for free and one
     * that does not gets an honestly empty answer. `listening` empty means no acceptor ever came up;
     * `inbound` zero with `listening` populated means the acceptor is up and nobody has dialled it,
     * which is the distinction that decides whether to look at the engine or at the network.
     */
    reachable(): Reachability;
    /**
     * The shim's view of its own sockets, or an empty list when there is no shim to ask.
     *
     * Every read goes back to the fd table rather than to anything cached here, because the whole
     * point of these fields is that they change without an alert: a tunnel drops, `close` fires on a
     * socket in the shim, and nothing in the alert stream ever mentions it.
     */
    private listeners;
    private shim;
    private observeReachability;
    /**
     * A length-prefixed UTF-8 string, as every variable-length field in the record stream is encoded.
     *
     * Decoded here rather than through the module's UTF8ToString because that takes a heap pointer
     * and stops at the first NUL, and none of these strings are terminated. A peer's client name in
     * particular is arbitrary bytes chosen by a stranger.
     */
    private readStr;
    private decodePeers;
    private decodeTrackers;
    private decodeResumeData;
    private decodeTorrentReady;
    private decodeStateUpdate;
    alerts(): AsyncIterableIterator<Alert>;
    /** Set by createSession once the relay reservation has settled. */
    setReservedPort(port: number | null): void;
    tick(): void;
    /**
     * Ends the session within the call. Asked from inside the engine's tick, from a storage method or a
     * host hook the tick called, it ends the session once that tick has returned, before anything else
     * runs, since the tick goes on using the session after the call.
     */
    destroy(): void;
}
/**
 * Bind a TCP listener and a UDP socket on one shared port number, before the session exists.
 *
 * This is what makes the announced port real. libtorrent snapshots a listen socket's endpoint from
 * getsockname between bind and listen and never refreshes it, and the shim's bind is asynchronous,
 * so the port has to be known up front or it can never be announced. Reserving it here and having
 * the shim adopt these exact sockets closes that gap.
 *
 * UDP is bound first, on port 0, and TCP then asks for the number the relay granted. That order is
 * deliberate: the UDP socket carries uTP and the DHT, and the DHT's implied_port makes storing nodes
 * record the port our datagrams actually came from, so matching TCP to UDP means every route to us,
 * tracker, PEX and DHT alike, names one working port. TCP and UDP are separate port spaces, so the
 * match usually lands first try; when it does not, a fresh pair is drawn.
 */
export declare function reserveListenPort(net: any, dgram: any, attempts?: number): Promise<PreboundSockets | null>;
/**
 * A host that carries nothing, for a session with no relay behind it, whose peers all come from
 * {@link Session.addPeerStream}.
 *
 * `net` refuses every connect at once and its listener never accepts, `dgram` binds and drops what
 * it is sent, and `dnsLookup` answers "no address" at once, so the engine's own lookup over HTTPS
 * is never used either. Trackers and web seeds a torrent names therefore fail without a byte
 * leaving. Pass `enableDht: false` and `reserveListenPort: false` beside it: there is nobody to
 * bootstrap from, and a reservation would wait out its 8 s for a port that cannot exist.
 *
 * ```ts
 * createSession({ ...offlineHost(), storage, enableDht: false, reserveListenPort: false })
 * ```
 */
export declare function offlineHost(): {
    net: any;
    dgram: any;
    dnsLookup: NonNullable<FknHost['dnsLookup']>;
};
export declare function createSession(options: SessionOptions): Promise<Session>;
