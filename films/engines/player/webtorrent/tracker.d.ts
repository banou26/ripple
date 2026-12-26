/** The tracker's announce interval is kept inside these, in seconds. */
export declare const ANNOUNCE_MIN_S = 60;
export declare const ANNOUNCE_MAX_S = 600;
/**
 * A lost socket is opened again after the first, doubling up to the second, plus up to a quarter of jitter, and at once
 * when the browser is online again.
 */
export declare const RECONNECT_MIN_MS = 10000;
export declare const RECONNECT_MAX_MS = 600000;
export declare const offerId: () => string;
/** A new id for one torrent in one session, so a tracker cannot join a person's torrents by it. */
export declare const peerId: () => string;
/** An info hash as the tracker protocol carries it: one character per byte, from its first 40 hex characters. */
export declare const binaryHash: (hex: string) => string;
/** The members of the platform's WebSocket that a tracker socket uses. */
export type WebSocketLike = {
    readonly readyState: number;
    onopen: ((event: any) => void) | null;
    onmessage: ((event: any) => void) | null;
    onclose: ((event: any) => void) | null;
    onerror: ((event: any) => void) | null;
    send(data: string): void;
    close(): void;
};
export type WebSocketClass = new (url: string) => WebSocketLike;
export type AnnounceEvent = 'started' | 'completed' | 'stopped';
export type Announce = {
    infoHash: string;
    peerId: string;
    uploaded: number;
    downloaded: number;
    left: number;
    event?: AnnounceEvent;
    offers: {
        offerId: string;
        sdp: string;
    }[];
};
export type Answer = {
    infoHash: string;
    peerId: string;
    toPeerId: string;
    offerId: string;
    sdp: string;
};
/** What the tracker said about a torrent. A field the tracker left out is null. */
export type Reply = {
    infoHash: string;
    intervalS: number | null;
    seeders: number | null;
    leechers: number | null;
};
/** An offer or an answer another peer sent through the tracker. */
export type Relayed = {
    infoHash: string;
    peerId: string;
    offerId: string;
    sdp: string;
};
/**
 * One socket to one WebSocket tracker, for every torrent of a session.
 *
 * It opens at once and again after a loss, until `close()`. Every hash and id is the protocol's binary string.
 * A message that does not parse, is not about a torrent announced on this socket, or carries a field of the
 * wrong shape is dropped and counted in `dropped`, and the socket stays open: one odd message must not stop
 * the other torrents. It refuses to send while the socket is not open, and says so by returning false.
 */
export declare class Tracker {
    readonly url: string;
    private readonly WebSocket;
    dropped: number;
    onopen: (() => void) | null;
    onclose: (() => void) | null;
    onreply: ((reply: Reply) => void) | null;
    /** The tracker refused an announce. `infoHash` is null when it did not say which. */
    onfailure: ((infoHash: string | null, reason: string) => void) | null;
    onoffer: ((offer: Relayed) => void) | null;
    onanswer: ((answer: Relayed) => void) | null;
    private socket;
    private listed;
    private retry;
    private losses;
    constructor(url: string, WebSocket: WebSocketClass);
    get connected(): boolean;
    announce({ infoHash, peerId, uploaded, downloaded, left, event, offers }: Announce): boolean;
    answer({ infoHash, peerId, toPeerId, offerId, sdp }: Answer): boolean;
    close(): void;
    private send;
    private readonly retryNow;
    private connect;
    private read;
    private accept;
}
