/**
 * The WebSocket trackers the owner chose to add to a torrent's own: WebTorrent's defaults that still answer.
 * Nothing announces to them unless a caller passes them as `trackers`: that option says which torrents do.
 */
export declare const DEFAULT_TRACKERS: string[];
/**
 * A torrent's tracker as the URL to open, or null when it is not a `ws` or `wss` URL or its host is the
 * person's own machine or network: `localhost`, a name with no dot, `.local`, or a loopback, private, shared
 * or link-local address. A browser asks permission before it opens such a socket for a public page.
 */
export declare const trackerUrl: (url: string) => string | null;
