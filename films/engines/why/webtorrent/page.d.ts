import { type Links, type RtcLinksOptions } from './links';
export { DEFAULT_ICE_SERVERS } from './links';
/** The members of the platform's MessagePort that both halves use. */
export type PortLike = {
    onmessage: ((event: any) => void) | null;
    postMessage(message: any, transfer: any[]): void;
};
/**
 * The page half: makes the browser's peer connections for the engine worker and carries their bytes.
 *
 * It holds no limit and no knowledge of torrents, and its one timer is the `CLOSE_AFTER_STEP_MS` a connection
 * is kept before it is closed: a page that is hidden runs its timers late, so every decision is the worker's,
 * and a late timer only closes a connection later. It drops every reference to a connection once its link
 * ended and that timer ran. Returns the function that closes every link and stops listening.
 */
export declare const servePeerLinks: (port: PortLike, options: RtcLinksOptions) => (() => void);
/**
 * The worker half: the links interface over the port whose other end `servePeerLinks` holds.
 *
 * A stream's `write` returns false once `SEND_HIGH` bytes wait for the page to pass them to the channel, and
 * `drain` follows at `SEND_LOW`. `remoteAddress` is always undefined: the page does not send addresses over.
 */
export declare const pageLinks: (port: PortLike) => Links;
