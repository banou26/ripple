import { a as rtcLinks, i as LinksFull, o as Stream, r as DEFAULT_ICE_SERVERS, t as pageLinks } from "./shared.js";
/**
* A lost socket is opened again after the first, doubling up to the second, plus up to a quarter of jitter, and at once
* when the browser is online again.
*/
var RECONNECT_MIN_MS = 1e4;
var RECONNECT_MAX_MS = 6e5;
var MAX_FRAME = 131072;
var MAX_SDP = 65536;
var MAX_OFFER_ID = 64;
var MAX_REASON = 200;
var PEER_ID_PREFIX = "-RP0001-";
var ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
var random = (length) => {
	let out = "";
	for (const byte of crypto.getRandomValues(new Uint8Array(length))) out += ALPHANUMERIC[byte % 62];
	return out;
};
var offerId = () => random(20);
/** A new id for one torrent in one session, so a tracker cannot join a person's torrents by it. */
var peerId = () => PEER_ID_PREFIX + random(12);
/** An info hash as the tracker protocol carries it: one character per byte, from its first 40 hex characters. */
var binaryHash = (hex) => {
	let out = "";
	for (let i = 0; i < 40; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
	return out;
};
var count = (value) => value === void 0 || typeof value === "number" && Number.isFinite(value) && value >= 0;
var whole = (value) => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
/**
* One socket to one WebSocket tracker, for every torrent of a session.
*
* It opens at once and again after a loss, until `close()`. Every hash and id is the protocol's binary string.
* A message that does not parse, is not about a torrent announced on this socket, or carries a field of the
* wrong shape is dropped and counted in `dropped`, and the socket stays open: one odd message must not stop
* the other torrents. It refuses to send while the socket is not open, and says so by returning false.
*/
var Tracker = class {
	url;
	WebSocket;
	dropped = 0;
	onopen = null;
	onclose = null;
	onreply = null;
	/** The tracker refused an announce. `infoHash` is null when it did not say which. */
	onfailure = null;
	onoffer = null;
	onanswer = null;
	socket = null;
	listed = /* @__PURE__ */ new Map();
	retry;
	losses = 0;
	constructor(url, WebSocket) {
		this.url = url;
		this.WebSocket = WebSocket;
		globalThis.addEventListener?.("online", this.retryNow);
		this.connect();
	}
	get connected() {
		return this.socket?.readyState === 1;
	}
	announce({ infoHash, peerId, uploaded, downloaded, left, event, offers }) {
		const sent = this.send({
			action: "announce",
			info_hash: infoHash,
			peer_id: peerId,
			uploaded: whole(uploaded),
			downloaded: whole(downloaded),
			left: whole(left),
			numwant: offers.length,
			event,
			offers: offers.map(({ offerId, sdp }) => ({
				offer_id: offerId,
				offer: {
					type: "offer",
					sdp
				}
			}))
		});
		if (sent) this.listed.set(infoHash, event !== "stopped");
		return sent;
	}
	answer({ infoHash, peerId, toPeerId, offerId, sdp }) {
		return this.send({
			action: "announce",
			info_hash: infoHash,
			peer_id: peerId,
			to_peer_id: toPeerId,
			offer_id: offerId,
			answer: {
				type: "answer",
				sdp
			}
		});
	}
	close() {
		globalThis.removeEventListener?.("online", this.retryNow);
		clearTimeout(this.retry);
		const socket = this.socket;
		this.socket = null;
		if (socket) {
			socket.onopen = socket.onmessage = socket.onclose = null;
			socket.close();
		}
	}
	send(message) {
		if (!this.connected) return false;
		this.socket.send(JSON.stringify(message));
		return true;
	}
	retryNow = () => {
		if (this.retry === void 0) return;
		clearTimeout(this.retry);
		this.losses = 0;
		this.connect();
	};
	connect() {
		this.retry = void 0;
		let socket;
		try {
			socket = new this.WebSocket(this.url);
		} catch {
			return;
		}
		this.socket = socket;
		socket.onopen = () => this.onopen?.();
		socket.onmessage = ({ data }) => this.read(data);
		socket.onclose = () => {
			this.socket = null;
			this.listed.clear();
			const wait = Math.min(RECONNECT_MIN_MS * 2 ** this.losses++, RECONNECT_MAX_MS);
			this.retry = setTimeout(() => this.connect(), wait * (1 + Math.random() / 4));
			this.onclose?.();
		};
	}
	read(data) {
		if (!this.accept(data)) this.dropped++;
	}
	accept(data) {
		if (typeof data !== "string" || data.length > MAX_FRAME) return false;
		let message;
		try {
			message = JSON.parse(data);
		} catch {
			return false;
		}
		if (message === null || typeof message !== "object") return false;
		const hash = message.info_hash;
		const failure = message["failure reason"];
		if (failure !== void 0) {
			if (typeof failure !== "string" || hash !== void 0 && !this.listed.get(hash)) return false;
			this.onfailure?.(hash ?? null, failure.slice(0, MAX_REASON));
			return true;
		}
		if (message.action !== "announce") return false;
		const listed = this.listed.get(hash);
		if (!listed) return listed === false && this.listed.delete(hash);
		this.losses = 0;
		const { offer, answer } = message;
		if (offer === void 0 && answer === void 0) {
			const { interval, complete, incomplete } = message;
			if (!count(interval) || !count(complete) || !count(incomplete)) return false;
			this.onreply?.({
				infoHash: hash,
				intervalS: interval === void 0 ? null : Math.min(600, Math.max(60, interval)),
				seeders: complete ?? null,
				leechers: incomplete ?? null
			});
			return true;
		}
		const description = offer ?? answer;
		const { peer_id: peer, offer_id: id } = message;
		if (offer !== void 0 && answer !== void 0) return false;
		if (description === null || typeof description !== "object") return false;
		if (typeof description.sdp !== "string" || description.sdp.length > MAX_SDP) return false;
		if (typeof peer !== "string" || peer.length !== 20) return false;
		if (typeof id !== "string" || id.length < 1 || id.length > MAX_OFFER_ID) return false;
		const relayed = {
			infoHash: hash,
			peerId: peer,
			offerId: id,
			sdp: description.sdp
		};
		if (offer) this.onoffer?.(relayed);
		else this.onanswer?.(relayed);
		return true;
	}
};
//#endregion
//#region src/webtorrent/trackers.ts
/**
* The WebSocket trackers the owner chose to add to a torrent's own: WebTorrent's defaults that still answer.
* Nothing announces to them unless a caller passes them as `trackers`: that option says which torrents do.
*/
var DEFAULT_TRACKERS = ["wss://tracker.openwebtorrent.com", "wss://tracker.webtorrent.dev"];
var PRIVATE_V4 = [
	[0, 8],
	[167772160, 8],
	[1681915904, 10],
	[2130706432, 8],
	[2851995648, 16],
	[2886729728, 12],
	[3232235520, 16]
];
var localV4 = (address) => PRIVATE_V4.some(([prefix, bits]) => address >>> 32 - bits === prefix >>> 32 - bits);
var localHost = (hostname) => {
	if (hostname.startsWith("[")) {
		const v6 = hostname.slice(1, -1);
		const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
		if (mapped) return localV4((parseInt(mapped[1], 16) << 16 | parseInt(mapped[2], 16)) >>> 0);
		return v6 === "::" || v6 === "::1" || /^fe[89ab][0-9a-f]:/.test(v6) || /^f[cd][0-9a-f]{2}:/.test(v6);
	}
	const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(hostname);
	if (v4) return localV4((+v4[1] << 24 | +v4[2] << 16 | +v4[3] << 8 | +v4[4]) >>> 0);
	const name = hostname.replace(/\.$/, "");
	return !name.includes(".") || name.endsWith(".localhost") || name.endsWith(".local");
};
/**
* A torrent's tracker as the URL to open, or null when it is not a `ws` or `wss` URL or its host is the
* person's own machine or network: `localhost`, a name with no dot, `.local`, or a loopback, private, shared
* or link-local address. A browser asks permission before it opens such a socket for a public page.
*/
var trackerUrl = (url) => {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
	return localHost(parsed.hostname) ? null : parsed.href;
};
//#endregion
//#region src/webtorrent/swarm.ts
var CHECKING = [1, 7];
var UPLOAD_MODE = 2;
/** Null while the session has nothing to say of the torrent: it is gone, or none of its status was pumped yet. */
var viewOf = (session, handle) => {
	const status = session.status(handle);
	const infoHash = session.infohash(handle);
	if (!status || !infoHash) return null;
	return {
		infoHash,
		trackers: session.webSocketTrackers(handle),
		running: !status.paused && status.errorCode === 0,
		checking: CHECKING.includes(status.state),
		uploadMode: (status.flags & UPLOAD_MODE) !== 0,
		hasMetadata: status.hasMetadata,
		private: session.isPrivate(handle),
		uploaded: status.sessionPayloadUpload,
		downloaded: status.sessionPayloadDownload,
		left: status.totalWanted - status.totalWantedDone,
		watched: session.hasStreamWindow(handle),
		hangUps: session.hangUps?.(handle) ?? 0
	};
};
var LIMITS = {
	torrentPeers: 20,
	sessionPeers: 60,
	connections: 80,
	perMinute: 40
};
var RESERVE = {
	watched: 0,
	downloading: 10,
	seeding: 20
};
var OFFERS_PER_ANNOUNCE = 10;
var LEFT_BEFORE_METADATA = 16384;
var MAKING_MS = 1e4;
/** The reference client's wait for an answer. */
var UNANSWERED_MS = 5e4;
var OPENING_MS = 3e4;
var UNDIALLED_MS = 1e4;
var QUIET_AFTER_CLOSE_MS = 6e4;
var ASK_AGAIN_MS = 65e3;
var QUIET_AFTER_SILENCE_MS = 6e5;
/** Remotes one torrent leaves alone at a time. Past it the oldest is forgotten. */
var MAX_QUIET = 200;
/** With `relay`: how often a torrent's ordinary peers are read, and how many of their addresses it remembers. */
var ORDINARY_EVERY_MS = 1e4;
var MAX_ORDINARY = 1e3;
/** Between announces until the tracker names its interval. */
var ANNOUNCE_MS = 12e4;
var BEAT_MS = 1e3;
/** The last announce has had neither a reply nor a refusal yet. */
var unanswered = (announcing) => (announcing.answeredAt ?? 0) < announcing.sentAt;
var seeding = (view) => view.hasMetadata && view.left <= 0;
var rank = (view) => view.watched ? "watched" : seeding(view) ? "seeding" : "downloading";
/**
* Its own trackers that are not local names, and the defaults unless it is private. Until the metadata says,
* it counts as private with the relay, where ordinary peers bring the metadata, and as public without.
*/
var trackersFor = (view, defaults, relay) => {
	const own = view.trackers.map(trackerUrl).filter((url) => url !== null);
	return [...new Set(view.private ?? relay ? own : [...own, ...defaults])];
};
/** Of our offer and theirs, both ends keep the one from the smaller id. */
var oursStands = (ourId, theirId) => ourId < theirId;
var addressOf = (endpoint) => endpoint.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
/** Forgets the oldest entries past `max`. A Map and a Set keep the order their keys were added in. */
var trim = (kept, max) => {
	for (const key of kept.keys()) {
		if (kept.size <= max) return;
		kept.delete(key);
	}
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
var webtorrentPeers = (session, options) => {
	const { links, WebSocket, relay = false } = options;
	const limits = {
		...LIMITS,
		...options.limits
	};
	const defaults = (options.trackers ?? []).map((url) => new URL(url).href);
	const trackers = /* @__PURE__ */ new Map();
	const torrents = /* @__PURE__ */ new Map();
	const byHash = /* @__PURE__ */ new Map();
	const memories = /* @__PURE__ */ new Map();
	let live = 0;
	let tokens = limits.perMinute;
	let refilledAt = Date.now();
	let full = false;
	let unmade = 0;
	let dropped = 0;
	let notifying = false;
	let closed = false;
	const changed = () => {
		if (notifying || closed) return;
		notifying = true;
		queueMicrotask(() => {
			notifying = false;
			peers.onchange?.();
		});
	};
	const known = (t) => {
		let count = 0;
		for (const conn of t.conns) if (conn.remote) count++;
		return count;
	};
	const sessionKnown = () => {
		let count = 0;
		for (const t of torrents.values()) count += known(t);
		return count;
	};
	/** How many connections a torrent may make now. */
	const room = (t) => {
		if (full || t.view.checking) return 0;
		const now = Date.now();
		tokens = Math.min(limits.perMinute, tokens + (now - refilledAt) * limits.perMinute / 6e4);
		refilledAt = now;
		const reserve = RESERVE[rank(t.view)];
		return Math.max(0, Math.floor(Math.min(limits.torrentPeers - known(t), limits.sessionPeers - sessionKnown() - reserve, limits.connections - live - reserve, tokens - reserve)));
	};
	const add = (t, via, ours, remote, id) => {
		const conn = {
			torrent: t,
			via,
			ours,
			remote,
			offerId: id,
			state: "making",
			deadline: Date.now() + MAKING_MS
		};
		t.conns.add(conn);
		live++;
		tokens--;
		changed();
		return conn;
	};
	/**
	* Leaves the remote of an attempt that ended alone for a while: for ten minutes, and its answers too, when
	* its stream says it stayed silent. An attempt the swarm itself gives up is not that: its stream has not
	* ended when this runs.
	*/
	const quieten = (t, remote, conn) => {
		const silent = conn.socket?.silent ?? false;
		t.quiet.set(remote, {
			until: Date.now() + (silent ? QUIET_AFTER_SILENCE_MS : QUIET_AFTER_CLOSE_MS),
			silent,
			address: silent ? conn.address : void 0
		});
		trim(t.quiet, MAX_QUIET);
		if (conn.state === "open" && !silent) t.askAt = Date.now() + ASK_AGAIN_MS;
	};
	const remove = (conn) => {
		const t = conn.torrent;
		if (!t.conns.delete(conn)) return false;
		live--;
		t.offers.delete(conn.offerId);
		if (conn.remote) quieten(t, conn.remote, conn);
		changed();
		return true;
	};
	const drop = (conn) => {
		if (remove(conn)) conn.link?.close();
	};
	const failed = (conn, error) => {
		if (error instanceof LinksFull) {
			full = true;
			unmade++;
		}
		remove(conn);
	};
	/** False, with the link closed, when the attempt was given up while the link was being made. */
	const attach = (conn, link) => {
		if (!conn.torrent.conns.has(conn)) {
			link.close();
			return false;
		}
		conn.link = link;
		link.onopen = (socket) => void opened(conn, socket);
		link.onclose = () => remove(conn);
		return true;
	};
	/** Reads where the torrent's ordinary peers are and remembers each, the ones still there as the newest. */
	const look = async (t) => {
		t.lookAt = Date.now() + ORDINARY_EVERY_MS;
		for (const { endpoint } of await session.peers?.(t.handle).catch(() => []) ?? []) {
			const address = addressOf(endpoint);
			t.ordinary.delete(address);
			t.ordinary.add(address);
		}
		trim(t.ordinary, MAX_ORDINARY);
	};
	const opened = async (conn, socket) => {
		const t = conn.torrent;
		conn.socket = socket;
		const address = conn.address = relay ? links.remoteAddress(conn.link) : void 0;
		if (address) {
			await look(t);
			if (!t.conns.has(conn)) return;
			if (t.ordinary.has(address)) return drop(conn);
			for (const quiet of t.quiet.values()) if (quiet.address === address) return drop(conn);
		}
		if (!conn.remote || !viewOf(session, t.handle)?.running) return drop(conn);
		try {
			session.addPeerStream(t.handle, socket);
		} catch {
			return drop(conn);
		}
		if (!t.conns.has(conn)) return;
		conn.state = "open";
		conn.deadline = Date.now() + UNDIALLED_MS;
		t.lastPeerAt = Date.now();
		changed();
	};
	const identity = (t) => ({
		infoHash: t.hash,
		peerId: t.peerId,
		uploaded: t.view.uploaded,
		downloaded: t.view.downloaded,
		left: t.view.hasMetadata ? t.view.left : LEFT_BEFORE_METADATA
	});
	const offer = async (t, via) => {
		const conn = add(t, via, true, null, offerId());
		try {
			const made = await links.offer();
			return attach(conn, made.link) ? {
				conn,
				sdp: made.sdp
			} : null;
		} catch (error) {
			failed(conn, error);
			return null;
		}
	};
	/**
	* As many offers as the tracker's count leaves somebody to answer, none from a seeding torrent where nobody
	* downloads. A count that leaves nobody keeps the round due: after a pause and a resume inside the tracker's
	* round trip the first reply is the one to `stopped`, which counts the swarm without us.
	*/
	const offerRound = async (t, announcing, uncounted = 0) => {
		if (seeding(t.view) && !announcing.leechers || !announcing.tracker.connected) return;
		const others = (announcing.seeders ?? 0) + (announcing.leechers ?? 0) - 1;
		const count = Math.min(OFFERS_PER_ANNOUNCE, room(t), others - t.conns.size + uncounted);
		if (count < 1) return;
		announcing.offersDue = false;
		const ready = (await Promise.all(Array.from({ length: count }, () => offer(t, announcing.tracker.url)))).filter((offered) => offered !== null).filter(({ conn }) => t.conns.has(conn));
		if (!ready.length) return;
		const sent = announcing.tracker.announce({
			...identity(t),
			offers: ready.map(({ conn, sdp }) => ({
				offerId: conn.offerId,
				sdp
			}))
		});
		for (const { conn } of ready) {
			if (!sent) {
				drop(conn);
				continue;
			}
			conn.state = "offered";
			conn.deadline = Date.now() + UNANSWERED_MS;
			t.offers.set(conn.offerId, conn);
		}
	};
	const answer = async (tracker, { infoHash, peerId: remote, offerId: id, sdp }) => {
		const t = byHash.get(infoHash);
		if (!t || remote === t.peerId || t.quiet.has(remote)) return;
		const same = [...t.conns].filter((conn) => conn.remote === remote);
		if (same.length) {
			if (same.some((conn) => conn.state === "open" || !conn.ours) || oursStands(t.peerId, remote)) return;
			same.forEach(drop);
		}
		if (room(t) < 1) return;
		const conn = add(t, tracker.url, false, remote, id);
		try {
			const made = await links.answer(sdp);
			if (!attach(conn, made.link)) return;
			if (!tracker.answer({
				infoHash,
				peerId: t.peerId,
				toPeerId: remote,
				offerId: id,
				sdp: made.sdp
			})) return drop(conn);
			conn.state = "answered";
			conn.deadline = Date.now() + OPENING_MS;
		} catch (error) {
			failed(conn, error);
		}
	};
	const accept = ({ infoHash, peerId: remote, offerId: id, sdp }) => {
		const t = byHash.get(infoHash);
		const conn = t?.offers.get(id);
		if (!t || !conn || conn.state !== "offered" || remote === t.peerId) return;
		if (t.quiet.get(remote)?.silent) return drop(conn);
		const same = [...t.conns].filter((other) => other.remote === remote);
		if (same.some((other) => other.state === "open" || other.ours)) return drop(conn);
		if (same.length && !oursStands(t.peerId, remote)) return drop(conn);
		same.forEach(drop);
		if (known(t) >= limits.torrentPeers || sessionKnown() + RESERVE[rank(t.view)] >= limits.sessionPeers) return drop(conn);
		conn.remote = remote;
		conn.state = "answered";
		conn.deadline = Date.now() + OPENING_MS;
		changed();
		conn.link.accept(sdp).catch(() => {});
	};
	const trackerAt = (url) => {
		const existing = trackers.get(url);
		if (existing) return existing;
		const tracker = new Tracker(url, WebSocket);
		trackers.set(url, tracker);
		tracker.onopen = () => {
			for (const t of torrents.values()) {
				const announcing = t.announcing.get(url);
				if (!announcing) continue;
				announcing.started = false;
				announcing.nextAt = 0;
			}
			announce();
			changed();
		};
		tracker.onclose = changed;
		tracker.onreply = ({ infoHash, intervalS, seeders, leechers }) => {
			const t = byHash.get(infoHash);
			const announcing = t?.announcing.get(url);
			if (!t || !announcing) return;
			if (intervalS !== null) {
				announcing.intervalMs = intervalS * 1e3;
				announcing.nextAt = announcing.sentAt + announcing.intervalMs;
			}
			announcing.seeders = seeders;
			announcing.leechers = leechers;
			announcing.answeredAt = Date.now();
			announcing.failure = null;
			changed();
			if (announcing.offersDue) offerRound(t, announcing);
		};
		tracker.onfailure = (infoHash, reason) => {
			for (const t of torrents.values()) {
				const announcing = t.announcing.get(url);
				if (!announcing || (infoHash === null ? !unanswered(announcing) : infoHash !== t.hash)) continue;
				announcing.failure = reason;
				announcing.answeredAt = Date.now();
				changed();
			}
		};
		tracker.onoffer = (offered) => void answer(tracker, offered);
		tracker.onanswer = accept;
		return tracker;
	};
	/** Every announce that is due on an open socket. Never with offers: those follow the count in the reply. */
	const announce = () => {
		const now = Date.now();
		for (const t of torrents.values()) for (const announcing of t.announcing.values()) {
			if (now < announcing.nextAt || !announcing.tracker.connected) continue;
			announcing.tracker.announce({
				...identity(t),
				event: announcing.started ? void 0 : "started",
				offers: []
			});
			full = false;
			announcing.offersDue = !announcing.started || !seeding(t.view);
			announcing.started = true;
			announcing.sentAt = now;
			announcing.nextAt = now + announcing.intervalMs;
		}
	};
	const tell = (t, announcing, event) => {
		announcing.tracker.announce({
			...identity(t),
			event,
			offers: []
		});
	};
	/**
	* Says `stopped` to each tracker of the torrent that `wanted` leaves out, and closes what came through it and
	* is not open yet. An open channel stays: it is a peer of the engine's by then, and libtorrent keeps the
	* peers a magnet had when its metadata says private.
	*/
	const leave = (t, wanted) => {
		for (const [url, announcing] of t.announcing) {
			if (wanted.includes(url)) continue;
			tell(t, announcing, "stopped");
			t.announcing.delete(url);
			for (const conn of t.conns) if (conn.via === url && conn.state !== "open") drop(conn);
			changed();
		}
	};
	const stop = (t) => {
		for (const announcing of t.announcing.values()) tell(t, announcing, "stopped");
		for (const conn of t.conns) drop(conn);
		torrents.delete(t.handle);
		byHash.delete(t.hash);
		changed();
	};
	/** Brings what the swarm holds for one torrent in line with what the session says of it now. */
	const reconcile = (handle) => {
		const view = viewOf(session, handle);
		let t = torrents.get(handle);
		if (!view) memories.delete(handle);
		if (!view?.running || t && t.view.hangUps !== view.hangUps) {
			if (t) stop(t);
			return;
		}
		const wanted = trackersFor(view, defaults, relay);
		if (view.checking) {
			if (t) {
				t.view.checking = true;
				leave(t, wanted);
			}
			return;
		}
		if (t?.view.uploadMode && !view.uploadMode && view.hasMetadata && !seeding(view)) {
			stop(t);
			t = void 0;
		}
		if (!t) {
			const memory = memories.get(handle) ?? {
				quiet: /* @__PURE__ */ new Map(),
				ordinary: /* @__PURE__ */ new Set()
			};
			memories.set(handle, memory);
			for (const [remote, { silent }] of memory.quiet) if (!silent) memory.quiet.delete(remote);
			t = {
				...memory,
				peerId: peerId(),
				handle,
				view,
				hash: binaryHash(view.infoHash),
				announcing: /* @__PURE__ */ new Map(),
				conns: /* @__PURE__ */ new Set(),
				offers: /* @__PURE__ */ new Map(),
				leeching: false,
				completed: false,
				lastPeerAt: null,
				lookAt: 0,
				askAt: 0
			};
			torrents.set(handle, t);
			byHash.set(t.hash, t);
			changed();
		}
		for (const url of wanted) {
			if (t.announcing.has(url)) continue;
			t.announcing.set(url, {
				tracker: trackerAt(url),
				started: false,
				offersDue: false,
				sentAt: 0,
				nextAt: 0,
				intervalMs: ANNOUNCE_MS,
				seeders: null,
				leechers: null,
				answeredAt: null,
				failure: null
			});
			changed();
		}
		leave(t, wanted);
		if (seeding(t.view) && !seeding(view)) for (const announcing of t.announcing.values()) announcing.nextAt = 0;
		t.view = view;
		if (view.hasMetadata && view.left > 0) t.leeching = true;
		if (t.leeching && !t.completed && seeding(view)) {
			t.completed = true;
			for (const announcing of t.announcing.values()) tell(t, announcing, "completed");
		}
	};
	const prune = () => {
		for (const [url, tracker] of trackers) {
			let used = false;
			for (const t of torrents.values()) used ||= t.announcing.has(url);
			if (used) continue;
			dropped += tracker.dropped;
			tracker.close();
			trackers.delete(url);
		}
	};
	const reconcileAll = () => {
		for (const handle of /* @__PURE__ */ new Set([...session.torrents(), ...torrents.keys()])) reconcile(handle);
	};
	const beat = () => {
		const now = Date.now();
		reconcileAll();
		for (const t of torrents.values()) {
			for (const conn of t.conns) {
				if (now < conn.deadline) continue;
				if (conn.state === "open" && conn.socket.listenerCount("data")) conn.deadline = Infinity;
				else drop(conn);
			}
			for (const [remote, { until, silent }] of t.quiet) {
				if (now < until) continue;
				t.quiet.delete(remote);
				if (silent) changed();
			}
			if (t.askAt && now >= t.askAt) {
				t.askAt = 0;
				let offered = 0;
				for (const conn of t.conns) if (conn.state === "offered") offered++;
				if (!seeding(t.view)) for (const announcing of t.announcing.values()) offerRound(t, announcing, offered);
			}
			if (relay && now >= t.lookAt) look(t);
		}
		prune();
		announce();
	};
	const peers = {
		onchange: null,
		close: () => {
			if (closed) return;
			closed = true;
			clearInterval(timer);
			for (const t of torrents.values()) stop(t);
			prune();
		},
		refresh: () => {
			if (closed) return;
			reconcileAll();
			prune();
			announce();
		},
		snapshot: () => ({
			dropped: [...trackers.values()].reduce((sum, tracker) => sum + tracker.dropped, dropped),
			unmade,
			torrents: [...torrents.values()].map((t) => {
				let open = 0;
				for (const conn of t.conns) if (conn.state === "open") open++;
				let silent = 0;
				for (const quiet of t.quiet.values()) if (quiet.silent) silent++;
				return {
					handle: t.handle,
					trackers: [...t.announcing].map(([url, { tracker, seeders, leechers, answeredAt, failure }]) => ({
						url,
						connected: tracker.connected,
						seeders,
						leechers,
						answeredAt,
						failure
					})),
					pending: t.conns.size - open,
					open,
					lastPeerAt: t.lastPeerAt,
					silent
				};
			})
		})
	};
	const timer = setInterval(beat, BEAT_MS);
	beat();
	return peers;
};
//#endregion
export { DEFAULT_ICE_SERVERS, DEFAULT_TRACKERS, LIMITS, LinksFull, Stream, Tracker, pageLinks, rtcLinks, trackerUrl, webtorrentPeers };
