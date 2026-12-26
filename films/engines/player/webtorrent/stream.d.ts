/** Sending stops once this many bytes wait in a queue, and resumes once the queue is back under `SEND_LOW`. */
export declare const SEND_HIGH: number;
export declare const SEND_LOW: number;
/** The largest piece of a write sent as one message. */
export declare const SLICE: number;
/** Bytes a stream keeps before anything reads it. A peer's handshake is 68. */
export declare const MAX_HELD: number;
/**
 * One peer connection as the socket libtorrent's shim takes from a host: what `Session.addPeerStream` is given.
 *
 * `write` keeps the bytes it is handed, so they must not change afterwards. It never throws. After a `write` that
 * returned false the caller waits for `drain`. Bytes that arrived before the first `data` listener are delivered
 * to it in order, and a listener added after the stream ended still hears `end`, `close` and `error`. It names no
 * `maxRecvQueue`: how much may sit unread is the engine's to say, which knows what it asked the peer for.
 */
export type PeerStream = {
    readonly backpressure: true;
    readonly paced: boolean;
    write(bytes: Uint8Array): boolean;
    destroy(): void;
    on(event: 'data', listener: (bytes: Uint8Array) => void): PeerStream;
    on(event: 'drain' | 'end' | 'close', listener: () => void): PeerStream;
    on(event: 'error', listener: (error: Error) => void): PeerStream;
};
/** Where a stream's writes go, and what its `destroy` closes. */
export type StreamSink = {
    write(bytes: Uint8Array): boolean;
    close(): void;
};
type Listener = (argument?: any) => void;
/**
 * A `PeerStream` over any transport that can take bytes and be closed. The transport calls `push`, `drained` and `end`.
 * One over a data channel is `paced` (see `PeerStreamSocket`).
 */
export declare class Stream implements PeerStream {
    private readonly sink;
    readonly paced: boolean;
    readonly backpressure = true;
    private listeners;
    private held;
    private heldBytes;
    private ended;
    private heard;
    private readonly openedAt;
    private destroyedAfter;
    constructor(sink: StreamSink, paced?: boolean);
    on(event: string, listener: Listener): this;
    /** How many listeners an event has. Zero for `data` means nothing reads the stream yet. */
    listenerCount(event: string): number;
    /**
     * It has ended and the remote never sent a byte, whichever end closed it. A stream its reader let go without
     * ever reading it does not count, nor one its reader destroyed in its first 5 s: neither says anything about
     * the remote.
     */
    get silent(): boolean;
    write(bytes: Uint8Array): boolean;
    destroy(): void;
    /** Bytes from the remote. */
    push(bytes: Uint8Array): void;
    /** The transport took everything written so far. */
    drained(): void;
    /** The transport is gone, with an error when it failed. */
    end(error?: Error): void;
    private emit;
}
export {};
