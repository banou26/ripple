import type * as api from './index';
export interface Stack {
    memory: WebAssembly.Memory;
    _initialize(): void;
    rtc_alloc(length: number): number;
    rtc_free(pointer: number, length: number): void;
    rtc_new(certificate: number, certificateLength: number, key: number, keyLength: number, ip: number, port: number, maxMessageSize: number, sendBufferSize: number): number;
    rtc_delete(connection: number): void;
    rtc_open(connection: number, label: number, length: number): number;
    rtc_accept_offer(connection: number, sdp: number, length: number): number;
    rtc_accept_answer(connection: number, sdp: number, length: number): number;
    rtc_accepts(connection: number, ip: number, port: number, data: number, length: number): number;
    rtc_receive(connection: number, ip: number, port: number, data: number, length: number): number;
    rtc_timeout(connection: number): number;
    rtc_poll(connection: number): number;
    rtc_write(connection: number, channel: number, binary: number, data: number, length: number): number;
    rtc_buffered(connection: number, channel: number): number;
    rtc_close_channel(connection: number, channel: number): void;
    rtc_close(connection: number): void;
    rtc_out_ptr(connection: number): number;
    rtc_out_len(connection: number): number;
    rtc_arg(connection: number): number;
    rtc_port(connection: number): number;
}
/** Chromium's two numbers: the largest message it sends, and the queue at which `send` throws. */
export declare const MAX_MESSAGE_SIZE = 262144;
export declare const ipv4: (text: string) => number | undefined;
type Description = {
    readonly type: 'offer' | 'answer';
    readonly sdp: string;
};
type Message = {
    bytes: Uint8Array;
    binary: boolean;
};
/** One factory: the wasm instance, the socket, and which connection each remote address belongs to. */
export declare class Host {
    #private;
    readonly x: Stack;
    readonly socket: api.DatagramSocket;
    readonly ip: number;
    readonly port: number;
    readonly allowPrivateCandidates: boolean;
    readonly sendBufferSize: number;
    readonly certificate: Uint8Array;
    readonly key: Uint8Array;
    /** What the stack wrote to standard error, which it does only when it panics. */
    readonly panic: {
        text: string;
    };
    readonly connections: Set<Connection>;
    readonly routes: Map<string, {
        connection: Connection;
        ip: number;
    }>;
    dropped: number;
    closed: boolean;
    constructor(x: Stack, socket: api.DatagramSocket, ip: number, port: number, allowPrivateCandidates: boolean, sendBufferSize: number, certificate: Uint8Array, key: Uint8Array, 
    /** What the stack wrote to standard error, which it does only when it panics. */
    panic: {
        text: string;
    });
    /**
     * Hands the socket a datagram, or holds it once MAX_BURST have gone out in this millisecond.
     * A closing factory holds nothing: the last words of every connection go out, however many.
     */
    transmit(data: Uint8Array, port: number, address: string): void;
    /** Copies `bytes` into the stack's memory, where they stay until the next `put`. */
    put(bytes: Uint8Array): number;
    create(): number;
    receive: (data: Uint8Array, remote: {
        address: string;
        port: number;
    }) => void;
    forget(connection: Connection): void;
    /** The socket failed (an error is given) or closed: no connection can go on. */
    fail: (error?: Error) => void;
    close(end?: (connection: Connection) => void): void;
}
declare class Channel {
    readonly connection: Connection;
    readonly label: string;
    readonly target: RTCDataChannel;
    /** The number the stack knows it by, once it has been handed to the stack. */
    index: number;
    state: RTCDataChannelState;
    /** The stack has the stream open and has not been asked to close it. */
    streaming: boolean;
    readonly queue: Message[];
    queuedBytes: number;
    /** Bytes the stack holds, written and not yet acknowledged by the peer, as last measured. */
    inStack: number;
    /** The peer may have acknowledged some since: measure again before trusting `inStack`. */
    stale: boolean;
    threshold: number;
    /** Above the threshold since the last `bufferedamountlow`. */
    high: boolean;
    constructor(connection: Connection, label: string);
    get buffered(): number;
    send(data: string | ArrayBuffer | ArrayBufferView): void;
    close(): void;
    closed(error?: DOMException): void;
}
/**
 * One peer connection's state and its drive of the stack.
 *
 * The stack's contract is that every call which changes a connection is followed by polling it
 * until it has nothing more to say, before the next such call. So every change is an operation
 * handed to `run`, which runs them one at a time with a full drain after each. An operation asked
 * for while one is in progress, by an event handler for instance, waits its turn.
 *
 * Two calls are not operations, because they ask nothing of the stack: `rtc_accepts`, and
 * `rtc_buffered`, which str0m reads through a mutable handle and so counts as a change. Draining
 * after it as well cost 8 to 14% of the upload rate on loopback, for a read that queues nothing.
 */
declare class Connection {
    #private;
    readonly host: Host;
    readonly target: RTCPeerConnection;
    handle: number;
    readonly channels: Map<number, Channel>;
    /** Channels made before the stack has an association to open them on. */
    readonly waiting: Channel[];
    local: Description | null;
    remote: Description | null;
    offer: string | null;
    answer: string | null;
    state: RTCPeerConnectionState;
    gathering: RTCIceGatheringState;
    /**
     * Where the stack last sent data: the remote end of the pair ICE chose. Empty until it has,
     * and once the connection has ended.
     */
    peerAddress: string;
    peerPort: number;
    readonly sctp: {
        maxMessageSize: number;
        transport: {
            iceTransport: {
                getSelectedCandidatePair: () => {
                    remote: {
                        address: string;
                        port: number;
                    };
                } | null;
            };
        };
    };
    constructor(host: Host, target: RTCPeerConnection);
    run(operation?: () => unknown): void;
    /**
     * As `run`, in a microtask. For what the caller asks from its own code, so that no event is
     * ever dispatched before the call that caused it has returned.
     */
    schedule(operation?: () => unknown): void;
    receive(ip: number, port: number, data: Uint8Array): void;
    createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel;
    createOffer(): {
        type: 'offer';
        sdp: string;
    };
    createAnswer(): {
        type: 'answer';
        sdp: string;
    };
    setLocalDescription(description?: RTCLocalSessionDescriptionInit): void;
    setRemoteDescription(description: RTCSessionDescriptionInit): void;
    /**
     * `closed` is the local close, which tells the peer. `failed` is every other end: the peer
     * closed or went quiet, the socket went, or the stack failed, and nothing more is sent.
     * Channels close either way, after an `error` event when a reason is given.
     */
    end(state: 'closed' | 'failed', error?: DOMException): void;
}
declare class RTCDataChannel extends EventTarget implements api.RTCDataChannel {
    #private;
    onopen: api.RTCDataChannel['onopen'];
    onmessage: api.RTCDataChannel['onmessage'];
    onbufferedamountlow: api.RTCDataChannel['onbufferedamountlow'];
    onerror: api.RTCDataChannel['onerror'];
    onclose: api.RTCDataChannel['onclose'];
    constructor(channel: Channel);
    get label(): string;
    get readyState(): RTCDataChannelState;
    get binaryType(): BinaryType;
    set binaryType(type: BinaryType);
    get bufferedAmount(): number;
    get bufferedAmountLowThreshold(): number;
    set bufferedAmountLowThreshold(bytes: number);
    send(data: string | ArrayBuffer | ArrayBufferView): void;
    close(): void;
}
export declare class RTCPeerConnection extends EventTarget implements api.RTCPeerConnection {
    #private;
    onconnectionstatechange: api.RTCPeerConnection['onconnectionstatechange'];
    ondatachannel: api.RTCPeerConnection['ondatachannel'];
    onicecandidate: api.RTCPeerConnection['onicecandidate'];
    onicegatheringstatechange: api.RTCPeerConnection['onicegatheringstatechange'];
    /** `createWebRTC` supplies `host`. `iceServers` is accepted and ignored: no STUN server is asked. */
    constructor(host: Host, _configuration?: RTCConfiguration);
    get connectionState(): RTCPeerConnectionState;
    get iceGatheringState(): RTCIceGatheringState;
    get localDescription(): Description | null;
    get remoteDescription(): Description | null;
    get sctp(): {
        maxMessageSize: number;
        transport: {
            iceTransport: {
                getSelectedCandidatePair: () => {
                    remote: {
                        address: string;
                        port: number;
                    };
                } | null;
            };
        };
    } | null;
    createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel;
    createOffer(): Promise<{
        type: 'offer';
        sdp: string;
    }>;
    createAnswer(): Promise<{
        type: 'answer';
        sdp: string;
    }>;
    setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void>;
    setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
    close(): void;
}
export {};
