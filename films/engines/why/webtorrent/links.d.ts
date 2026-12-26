import { Stream } from './stream';
/** The STUN host the owner chose, the one qBittorrent, libtorrent and WebTorrent use. Nothing asks it unless a caller passes it. */
export declare const DEFAULT_ICE_SERVERS: {
    urls: string;
}[];
/** The local description is read at gathering complete, this long after the first reflexive candidate, or at the cap. */
export declare const REFLEXIVE_GRACE_MS = 300;
export declare const GATHER_CAP_MS = 3000;
/** A connection is closed no sooner than this after its last signalling step. */
export declare const CLOSE_AFTER_STEP_MS = 5;
/** One connection attempt. `onopen` and `onclose` fire at most once each; `onclose` does not follow a `close()`. */
export type Link = {
    /** Applies the remote's answer to our offer. A refused answer closes the link and rejects. A closed link rejects. */
    accept(remoteSdp: string): Promise<void>;
    onopen: ((socket: Stream) => void) | null;
    onclose: (() => void) | null;
    close(): void;
};
export type Made = {
    sdp: string;
    link: Link;
};
/** A factory of connection attempts: the one seam between the signalling and a WebRTC implementation. */
export type Links = {
    offer(): Promise<Made>;
    answer(remoteSdp: string): Promise<Made>;
    /** The remote address of an open link where the implementation can tell, for the caller to compare and drop. */
    remoteAddress(link: Link): string | undefined;
};
/**
 * `offer` and `answer` reject with this when the class would not make a connection: there is no slot now
 * (Chromium allows 500 a page), which says nothing about a later try.
 */
export declare class LinksFull extends Error {
}
/** What a connection reports while it collects its own addresses. */
export type Gathering = {
    reflexive: Promise<void>;
    complete: Promise<void>;
};
/** Decides when a local description is read: resolves at that moment. */
export type Gathered = (gathering: Gathering) => Promise<void>;
/**
 * The `Gathered` used unless a caller passes one: gathering complete, `REFLEXIVE_GRACE_MS` after the first
 * reflexive candidate, or `GATHER_CAP_MS`, whichever is first. Its timers run in the thread that calls it.
 */
export declare const gatherCap: Gathered;
/**
 * An `on` handler that is handed `E`. A method's type, which lets a handler written for a wider event fit: that
 * is what makes the platform's own class fit the two shapes below.
 */
type Handler<E = unknown> = {
    handler(event: E): void;
}['handler'] | null;
type Description = {
    type: 'offer' | 'answer' | 'pranswer' | 'rollback';
    sdp?: string;
};
type IceServer = {
    urls: string | string[];
    username?: string;
    credential?: string;
};
/** The members of the platform's RTCDataChannel that `rtcLinks` uses. */
export type DataChannelLike = {
    binaryType: string;
    readonly readyState: string;
    readonly bufferedAmount: number;
    bufferedAmountLowThreshold: number;
    onopen: Handler;
    onmessage: Handler<{
        readonly data: unknown;
    }>;
    onclose: Handler;
    onerror: Handler;
    onbufferedamountlow: Handler;
    send(data: ArrayBufferView): void;
    close(): void;
};
/**
 * The members of the platform's RTCPeerConnection that `rtcLinks` uses: the one shape a class has to have. The
 * platform's own class, `RTCPeerConnection` of `@banou/ponyfill` and the class of `libtorrent-wasm/webrtc` each
 * fit it as they are.
 */
export type PeerConnectionLike = {
    readonly localDescription: {
        readonly sdp: string;
    } | null;
    readonly iceGatheringState: string;
    readonly connectionState: string;
    /**
     * May be absent, and is null until a description is set. `maxMessageSize` caps a message, and the selected
     * pair's remote address is what `remoteAddress` answers: null until ICE has chosen a pair.
     */
    readonly sctp?: {
        readonly maxMessageSize: number;
        readonly transport: {
            readonly iceTransport: {
                getSelectedCandidatePair(): {
                    readonly remote: {
                        readonly address: string | null;
                    };
                } | null;
            };
        };
    } | null;
    onicecandidate: Handler<{
        readonly candidate: {
            readonly candidate?: string;
        } | null;
    }>;
    onicegatheringstatechange: Handler;
    onconnectionstatechange: Handler;
    ondatachannel: Handler<{
        readonly channel: DataChannelLike;
    }>;
    createDataChannel(label: string): DataChannelLike;
    createOffer(): Promise<Description>;
    createAnswer(): Promise<Description>;
    setLocalDescription(description: Description): Promise<void>;
    setRemoteDescription(description: Description): Promise<void>;
    close(): void;
};
export type RtcLinksOptions = {
    /** The browser's own class, or any class with its shape. */
    RTCPeerConnection: new (configuration: {
        iceServers: IceServer[];
    }) => PeerConnectionLike;
    iceServers?: IceServer[];
};
/** `Links`, where a caller may also say when each description is read. */
export type RtcLinks = {
    offer(gathered?: Gathered): Promise<Made>;
    answer(remoteSdp: string, gathered?: Gathered): Promise<Made>;
    remoteAddress(link: Link): string | undefined;
};
/**
 * Connection attempts over anything shaped like the platform's RTCPeerConnection, one data channel each.
 *
 * It promises a description within `GATHER_CAP_MS` (or whenever `gathered` says), a stream that keeps what the
 * remote sent before anything read it, sends cut to the connection's message limit and paced by the channel's
 * `bufferedAmount`, and that a closed link leaves none of its handlers on the connection. However a link ends,
 * its channel is closed at once and its connection `CLOSE_AFTER_STEP_MS` after its last signalling step or
 * later, on a timer of the thread it runs in when that moment is still ahead. The link itself still reaches
 * its connection, so the connection is freed once the caller lets the link go. It contacts nothing by itself:
 * the ICE servers are the caller's.
 */
export declare const rtcLinks: ({ RTCPeerConnection, iceServers }: RtcLinksOptions) => RtcLinks;
export {};
