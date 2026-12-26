//#region src/index.ts
var TORRENT_STATE = {
	checkingFiles: 1,
	downloadingMetadata: 2,
	downloading: 3,
	finished: 4,
	seeding: 5,
	checkingResumeData: 7
};
var INCOMING_RE = /^incoming connection from (\S+) \(([^)]*)\)/;
var LISTENING_RE = /^successfully listening on \[([^\]]*)\] (\S+)/;
var LISTEN_FAILED_RE = /^listening on .* failed:/;
var utf8 = new TextDecoder();
var REC_TORRENT_READY = 4026531841;
var REC_STATE_UPDATE = 4026531842;
var REC_RESUME_DATA = 4026531844;
var REC_PEERS = 4026531845;
var REC_TRACKERS = 4026531846;
/**
* libtorrent's own peer flag bits, from peer_info.hpp:113-213. Named here rather than decoded in
* C++ so the wire stays one integer and a flag added later costs nothing on the engine side.
*/
var PEER_FLAG = {
	interesting: 1,
	choked: 2,
	remoteInterested: 4,
	remoteChoked: 8,
	supportsExtensions: 16,
	/** We opened the connection. Its absence is what makes a peer an inbound one. */
	localConnection: 32,
	handshake: 64,
	connecting: 128,
	onParole: 512,
	seed: 1024,
	optimisticUnchoke: 2048,
	snubbed: 4096,
	uploadOnly: 8192,
	endgameMode: 16384,
	holepunched: 32768,
	i2pSocket: 65536,
	utpSocket: 1 << 17,
	sslSocket: 1 << 18,
	rc4Encrypted: 1 << 19,
	plaintextEncrypted: 1 << 20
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
var TORRENT_FLAG = {
	/** Assume every file is already complete and skip hashing. Wrong once and the torrent is a liar. */
	seedMode: 1,
	/** Upload only: keep serving what we have and request nothing. */
	uploadMode: 2,
	shareMode: 4,
	applyIpFilter: 8,
	paused: 16,
	autoManaged: 32,
	duplicateIsError: 64,
	updateSubscribe: 128,
	/** Seed to one peer at a time until the swarm has a full copy. Only meaningful while seeding. */
	superSeeding: 256,
	/** Pieces in file order rather than rarest first, which is what streaming needs. */
	sequentialDownload: 512,
	stopWhenReady: 1024,
	overrideTrackers: 2048,
	overrideWebSeeds: 4096,
	needSaveResume: 8192,
	/** Set to STOP using the DHT for this torrent. */
	disableDht: 1 << 19,
	/** Set to STOP using local peer discovery. Inert here: the session disables LSD outright. */
	disableLsd: 1 << 20,
	/** Set to STOP exchanging peers with other peers. */
	disablePex: 1 << 21,
	noVerifyFiles: 1 << 22,
	defaultDontDownload: 1 << 23,
	/**
	* Keep the peers that only upload when every wanted piece is here, and let them keep us. Without it
	* a torrent loses its seeds in that moment, though it may want more a second later, as one that is
	* watched does. It is no part of the resume data, and a complete torrent closes such peers anyway.
	*/
	stayConnected: 1 << 30
};
/** Where a torrent sits in libtorrent's queue can be moved by one step or to either end. */
var QUEUE_MOVE = {
	top: 0,
	up: 1,
	down: 2,
	bottom: 3
};
/** Where we learned about a peer. peer_info.hpp:220-237. */
var PEER_SOURCE = {
	tracker: 1,
	dht: 2,
	pex: 4,
	lsd: 8,
	resumeData: 16,
	/** The peer dialled us. */
	incoming: 32
};
/** libtorrent download priorities. Anything above 7 truncates into a 3-bit field, and 8 would
*  land as 0, i.e. never download, so stay on these values. */
var PRIORITY = {
	/** never download this piece */
	skip: 0,
	/** below default: picked only once nothing else is available */
	low: 1,
	/** the default every piece starts at */
	normal: 4,
	/** top priority. Note this expresses no ORDER, see setStreamWindow. */
	top: 7
};
var STREAMS_OF_A_KIND = (1 << 22) / 2;
var STREAM_PORT = 6881;
var STREAM_DIAL_TIMEOUT_MS = 1e4;
var STREAM_MAX_RECV_QUEUE = 100663296;
/** Where an `address` or `address:port` sits in the stream range, or -1 outside it. */
var streamIndex = (endpoint) => {
	const m = /^100\.(\d+)\.(\d+)\.(\d+)(?::\d+)?$/.exec(endpoint);
	if (!m || (+m[1] & 192) !== 64) return -1;
	return (+m[1] & 63) << 16 | +m[2] << 8 | +m[3];
};
var DEFAULT_READ_TIMEOUT_MS = 6e4;
var DEFAULT_WINDOW_PIECES = 12;
var DEFAULT_DEADLINE_STEP_MS = 1e3;
var Session = class {
	mod;
	storage;
	destroyed = false;
	fallbackTimer;
	filesByHandle = /* @__PURE__ */ new Map();
	bitfieldByHandle = /* @__PURE__ */ new Map();
	statusByHandle = /* @__PURE__ */ new Map();
	pieceWaiters = [];
	resumeWaiters = [];
	peersByHandle = /* @__PURE__ */ new Map();
	trackersByHandle = /* @__PURE__ */ new Map();
	peerWaiters = [];
	trackerWaiters = [];
	priosByHandle = /* @__PURE__ */ new Map();
	deadlineRefs = /* @__PURE__ */ new Map();
	textAlerts = [];
	streams = /* @__PURE__ */ new Map();
	nextStream = Math.floor(Math.random() * STREAMS_OF_A_KIND);
	handles = /* @__PURE__ */ new Set();
	hungUp = /* @__PURE__ */ new Map();
	windows = /* @__PURE__ */ new Map();
	reachability = {
		listening: {},
		listenFailed: [],
		inbound: 0,
		inboundByTransport: {},
		lastInbound: null,
		port: null
	};
	constructor(mod, options) {
		this.mod = mod;
		this.storage = options.storage ?? null;
		if (options.utpReceiveBufferBytes) mod._lt_set_utp_receive_buffer(options.utpReceiveBufferBytes);
		if (options.enableDht === false) mod._lt_set_dht(0);
		if (options.extraCaPem) {
			const ptr = mod.stringToNewUTF8(options.extraCaPem);
			try {
				mod._lt_set_extra_ca_pem(ptr);
			} finally {
				mod._free(ptr);
			}
		} else mod._lt_set_extra_ca_pem?.(0);
		if (options.rateLimits) {
			const { download, upload, limitLocalPeers } = options.rateLimits;
			mod._lt_session_set_rate_limits(Math.max(0, Math.floor(download ?? 0)), Math.max(0, Math.floor(upload ?? 0)), limitLocalPeers == null ? -1 : limitLocalPeers ? 1 : 0);
		}
		if (mod._lt_session_create() !== 0) throw new Error("lt_session_create returned non-zero");
		if (mod.fkn) mod.fkn.takeStream = (address) => this.takeStream(address);
		const tickMs = options.tickIntervalMs ?? 250;
		this.fallbackTimer = setInterval(() => this.tick(), tickMs);
	}
	addMagnet(magnet, savePath = "/downloads") {
		const m = this.mod;
		const magnetPtr = m.stringToNewUTF8(magnet);
		const pathPtr = m.stringToNewUTF8(savePath);
		try {
			return this.added(m._lt_session_add_magnet(magnetPtr, pathPtr));
		} finally {
			m._free(magnetPtr);
			m._free(pathPtr);
		}
	}
	addTorrentFile(buffer, savePath = "/downloads") {
		const m = this.mod;
		const ptr = m._malloc(buffer.length);
		m.HEAPU8.set(buffer, ptr);
		const pathPtr = m.stringToNewUTF8(savePath);
		try {
			return this.added(m._lt_session_add_torrent_file(ptr, buffer.length, pathPtr));
		} finally {
			m._free(ptr);
			m._free(pathPtr);
		}
	}
	addTorrentWithResume(resume, savePath = "/downloads") {
		const m = this.mod;
		const ptr = m._malloc(resume.length);
		m.HEAPU8.set(resume, ptr);
		const pathPtr = m.stringToNewUTF8(savePath);
		try {
			return this.added(m._lt_session_add_torrent_with_resume(ptr, resume.length, pathPtr));
		} finally {
			m._free(ptr);
			m._free(pathPtr);
		}
	}
	added(id) {
		if (id > 0) this.handles.add(id);
		return id >>> 0;
	}
	/**
	* The handle of every torrent the session holds: each one an add returned, until it is removed.
	*
	* A handle is listed from the call that added it, which is before the engine can say anything
	* about the torrent: {@link status} and {@link infohash} answer null until alerts were pumped.
	* A command takes it from that call on, and runs behind the add.
	*/
	torrents() {
		return [...this.handles];
	}
	/**
	* Remove a torrent, and with `deleteFiles` its files, on the next tick. That holds from the add
	* that returned the handle, before any alert was pumped, and an add of the same torrent asked for
	* after it then stands. A save still waiting for its answer is refused. False when the engine
	* never gave this handle out.
	*/
	removeTorrent(handle, deleteFiles = false) {
		const removed = this.mod._lt_session_remove_torrent_ex(handle, deleteFiles ? 1 : 0) === 0;
		this.failPieceWaiters(/* @__PURE__ */ new Error(`read: torrent ${handle} was removed`), handle);
		this.resumeWaiters = this.resumeWaiters.filter((w) => {
			if (w.handle !== handle) return true;
			clearTimeout(w.timer);
			w.reject(/* @__PURE__ */ new Error(`save_resume_data: torrent ${handle} was removed`));
			return false;
		});
		this.handles.delete(handle);
		this.noteWindow(handle);
		this.filesByHandle.delete(handle);
		this.bitfieldByHandle.delete(handle);
		this.statusByHandle.delete(handle);
		this.priosByHandle.delete(handle);
		this.deadlineRefs.delete(handle);
		this.hungUp.delete(handle);
		return removed;
	}
	/**
	* How often a pause or a check closed all connections of the torrent. Either can be over before anybody looks at the
	* status again. libtorrent dials its own peers after it, and what hands peers to {@link addPeerStream} finds them again
	* once this has grown.
	*/
	hangUps(handle) {
		return this.hungUp.get(handle) ?? 0;
	}
	hangUp(handle) {
		if (this.handles.has(handle)) this.hungUp.set(handle, this.hangUps(handle) + 1);
	}
	pauseTorrent(handle) {
		this.hangUp(handle);
		this.mod._lt_torrent_pause(handle);
	}
	resumeTorrent(handle) {
		this.mod._lt_torrent_resume(handle);
	}
	/**
	* Re-verify every piece against the bytes on disk, for when the files and the recorded
	* have-set have drifted apart. The torrent forgets what it has first, so any saved
	* resume blob for it is stale from this point and should be discarded. It reports
	* through the usual status updates, with `state` at checkingResumeData then
	* checkingFiles and `progress` tracking the check rather than the download. A paused or
	* errored torrent cannot be scheduled for a check, so this clears both.
	*/
	forceRecheck(handle) {
		this.hangUp(handle);
		this.mod._lt_torrent_force_recheck(handle);
	}
	/**
	* The torrent's resume data, for {@link addTorrentWithResume}. Answered from the add that returned
	* the handle on, and only while something pumps alerts. Rejected at once for a handle this session
	* does not hold, and after `timeoutMs` when no answer came.
	*/
	saveResumeData(handle, timeoutMs = 8e3) {
		if (!this.handles.has(handle) || this.mod._lt_torrent_save_resume_data(handle) !== 0) return Promise.reject(/* @__PURE__ */ new Error(`save_resume_data: no torrent ${handle}`));
		return new Promise((resolve, reject) => {
			const waiter = {
				handle,
				resolve,
				reject,
				timer: setTimeout(() => {
					const i = this.resumeWaiters.indexOf(waiter);
					if (i >= 0) {
						this.resumeWaiters.splice(i, 1);
						reject(/* @__PURE__ */ new Error("save_resume_data timed out"));
					}
				}, timeoutMs)
			};
			this.resumeWaiters.push(waiter);
		});
	}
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
	addPeerStream(handle, socket) {
		const index = this.nextStream + (socket.paced ? 0 : STREAMS_OF_A_KIND);
		this.nextStream = (this.nextStream + 1) % STREAMS_OF_A_KIND;
		const address = `100.${64 + (index >> 16)}.${index >> 8 & 255}.${index & 255}`;
		socket.maxRecvQueue ??= STREAM_MAX_RECV_QUEUE;
		this.streams.set(address, {
			socket,
			timer: setTimeout(() => this.dropStream(address, `libtorrent did not dial within ${STREAM_DIAL_TIMEOUT_MS} ms`), STREAM_DIAL_TIMEOUT_MS)
		});
		this.drainAlerts();
		if (this.mod._lt_torrent_add_channel_peer(handle, 1681915904 + index, STREAM_PORT) !== 0) this.dropStream(address, `the engine has no torrent ${handle}`);
		return {
			address,
			port: STREAM_PORT
		};
	}
	takeStream(address) {
		const entry = this.streams.get(address);
		if (!entry) return void 0;
		this.streams.delete(address);
		clearTimeout(entry.timer);
		return entry.socket;
	}
	dropStream(address, why) {
		const socket = this.takeStream(address);
		try {
			socket?.destroy(/* @__PURE__ */ new Error(`addPeerStream: ${why}`));
		} catch {}
	}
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
	peers(handle, timeoutMs = 4e3) {
		this.mod._lt_torrent_post_peers(handle);
		return this.awaitList(this.peerWaiters, this.peersByHandle, handle, timeoutMs);
	}
	/** The last peer list received, without asking for a new one. Empty before the first {@link peers}. */
	lastPeers(handle) {
		return this.peersByHandle.get(handle) ?? [];
	}
	/** The torrent's trackers and their state. Async for the same reason {@link peers} is. */
	trackers(handle, timeoutMs = 4e3) {
		this.mod._lt_torrent_post_trackers(handle);
		return this.awaitList(this.trackerWaiters, this.trackersByHandle, handle, timeoutMs);
	}
	/** The last tracker list received, without asking for a new one. */
	lastTrackers(handle) {
		return this.trackersByHandle.get(handle) ?? [];
	}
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
	addTrackers(handle, urls) {
		const m = this.mod;
		const refused = [];
		for (const url of urls) {
			const ptr = m.stringToNewUTF8(url.trim());
			try {
				if (m._lt_torrent_add_tracker(handle, ptr) !== 0) refused.push(url);
			} finally {
				m._free(ptr);
			}
		}
		return refused;
	}
	/**
	* How many connected peers have each piece, one entry a piece, for an availability bar. Read from
	* the engine on the call. Null before {@link files} answers, and empty while libtorrent keeps no
	* count: for a torrent that has every piece, or one still checking its files.
	*/
	pieceAvailability(handle) {
		const layout = this.filesByHandle.get(handle);
		if (!layout) return null;
		const m = this.mod;
		const ptr = m._malloc(layout.numPieces * 2);
		try {
			const n = m._lt_torrent_piece_availability(handle, ptr, layout.numPieces);
			return n < 0 ? null : new Uint16Array(m.HEAPU8.buffer, ptr, n).slice();
		} finally {
			m._free(ptr);
		}
	}
	/** How many nodes the DHT knows, 0 while it is off. Cheap enough to read every second. */
	dhtNodes() {
		return this.mod._lt_session_dht_nodes();
	}
	awaitList(waiters, cache, handle, timeoutMs) {
		return new Promise((resolve) => {
			const waiter = {
				handle,
				resolve,
				timer: setTimeout(() => {
					const i = waiters.indexOf(waiter);
					if (i >= 0) {
						waiters.splice(i, 1);
						resolve(cache.get(handle) ?? []);
					}
				}, timeoutMs)
			};
			waiters.push(waiter);
		});
	}
	/** Settle every waiter for this handle, and only for this handle. */
	resolveOne(waiters, handle, list) {
		for (let i = waiters.length - 1; i >= 0; i--) {
			const w = waiters[i];
			if (w.handle !== handle) continue;
			clearTimeout(w.timer);
			waiters.splice(i, 1);
			w.resolve(list);
		}
	}
	/** The torrent's file layout (path/size/absolute offset) + piece geometry.
	*  null until metadata + storage are ready (the torrent-ready record). */
	files(handle) {
		return this.filesByHandle.get(handle) ?? null;
	}
	/** The have-set bitfield + geometry, for rendering downloaded ranges. */
	bitfield(handle) {
		const bf = this.bitfieldByHandle.get(handle);
		const layout = this.filesByHandle.get(handle);
		if (!bf || !layout) return null;
		return {
			pieces: bf.pieces,
			numPieces: bf.numPieces,
			pieceLength: layout.pieceLength,
			length: layout.totalSize
		};
	}
	/** Latest status (peers/speeds/progress/state). null until first state update. */
	status(handle) {
		return this.statusByHandle.get(handle) ?? null;
	}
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
	async read(handle, fileIndex, offset, len, opts = {}) {
		const layout = this.filesByHandle.get(handle);
		if (!layout) throw new Error(`read: no layout for handle ${handle} (metadata not ready)`);
		const file = layout.files[fileIndex];
		if (!file) throw new Error(`read: no file ${fileIndex}`);
		if (!this.storage) throw new Error("read: no storage backend configured");
		if (offset < 0) throw new RangeError(`read: negative offset ${offset}`);
		const want = Math.min(len, file.size - offset);
		if (want <= 0) return /* @__PURE__ */ new Uint8Array(0);
		const { pieceLength } = layout;
		const absStart = file.offset + offset;
		const p0 = Math.floor(absStart / pieceLength);
		const p1 = Math.min(layout.numPieces - 1, Math.floor((absStart + want - 1) / pieceLength));
		if (!this.hasPieces(handle, p0, p1)) {
			const deadlineMs = opts.deadlineMs === void 0 ? 0 : opts.deadlineMs;
			if (deadlineMs !== null) {
				const keep = Number(this.goesOn(handle, p0));
				for (let p = p0; p <= p1; p++) this.mod._lt_torrent_set_piece_deadline(handle, p, deadlineMs, keep, 1);
				this.retainDeadlines(handle, p0, p1);
			}
			this.mod._lt_torrent_post_status(handle);
			try {
				await this.awaitPieces(handle, p0, p1, opts);
			} finally {
				if (deadlineMs !== null) this.releaseDeadlines(handle, p0, p1);
			}
		}
		const data = await this.storage.read(layout.storageIndex, fileIndex, offset, want);
		return data instanceof Uint8Array ? data : new Uint8Array(data);
	}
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
	setStreamWindow(handle, claims, opts = {}) {
		const layout = this.filesByHandle.get(handle);
		if (!layout) return false;
		const { pieceLength, numPieces } = layout;
		const windowPieces = Math.max(1, Math.floor(opts.windowPieces ?? DEFAULT_WINDOW_PIECES));
		const stepMs = Math.max(0, Math.floor(opts.deadlineStepMs ?? DEFAULT_DEADLINE_STEP_MS));
		const claimedPriority = opts.claimedPriority ?? PRIORITY.normal;
		const unclaimedPriority = opts.unclaimedPriority ?? PRIORITY.normal;
		const prios = new Uint8Array(numPieces).fill(unclaimedPriority);
		const kept = opts.keep && new Uint8Array(numPieces);
		if (kept) for (const { start, end } of opts.keep) kept.fill(1, Math.max(0, start), Math.max(0, end));
		const ladder = /* @__PURE__ */ new Map();
		let first = 0;
		let resolved = 0;
		for (const claim of claims) {
			const file = layout.files[claim.fileIndex];
			if (!file || file.size <= 0) continue;
			resolved++;
			const p0 = Math.floor(file.offset / pieceLength);
			const p1 = Math.min(numPieces - 1, Math.floor((file.offset + file.size - 1) / pieceLength));
			for (let p = p0; p <= p1; p++) if (!kept || kept[p]) prios[p] = claimedPriority;
			const at = Math.min(Math.max(claim.offset, 0), Math.max(0, file.size - 1));
			const head = Math.min(Math.max(Math.floor((file.offset + at) / pieceLength), p0), p1);
			if (resolved === 1) first = head;
			for (let k = 0; k < windowPieces; k++) {
				const p = head + k;
				if (p > p1) break;
				prios[p] = PRIORITY.top;
				const ms = k * stepMs;
				const prev = ladder.get(p);
				if (prev === void 0 || ms < prev) ladder.set(p, ms);
			}
		}
		if (!resolved) return false;
		const goesOn = this.goesOn(handle, first);
		this.mod._lt_torrent_clear_piece_deadlines(handle);
		this.prioritizePieces(handle, prios);
		if (opts.deadlines !== false) for (const [piece, ms] of ladder) this.mod._lt_torrent_set_piece_deadline(handle, piece, ms, Number(goesOn), 0);
		this.noteWindow(handle, opts.deadlines !== false ? ladder : void 0);
		this.reissueReadDeadlines(handle, goesOn);
		if (opts.sequential !== false) this.mod._lt_torrent_set_sequential(handle, 1, first);
		return true;
	}
	/**
	* Notes a torrent's window, or with none that it has gone. While anybody reads, peers have less on order. Not always: a
	* plain download from peers 600 ms away took 13 % longer with that.
	*/
	noteWindow(handle, ladder) {
		const read = this.windows.size > 0;
		if (ladder) this.windows.set(handle, ladder);
		else this.windows.delete(handle);
		if (read !== this.windows.size > 0) this.mod._lt_session_set_reading(Number(!read));
	}
	/**
	* Whether a reader at `piece` goes on from the window planned last, so that what is on order now is
	* what comes next: nothing is missing between the piece they will wait for and that window.
	*/
	goesOn(handle, piece) {
		const window = this.windows.get(handle);
		if (!window) return false;
		const held = (p) => this.hasPieces(handle, p, p);
		while (held(piece)) piece++;
		while (!window.has(piece) && !window.has(piece - 1) && held(piece - 1)) piece--;
		return window.has(piece) || window.has(piece - 1);
	}
	/**
	* Whether somebody is reading the torrent now: true from a {@link setStreamWindow} that planned
	* a window with deadlines until {@link clearStreamWindow}, {@link prioritizeRange} or a window
	* planned with `deadlines: false`, each of which replaces it, or the torrent's removal. A window
	* with no deadlines is a save, which nobody waits on. It is how anything beside the caller
	* learns of a reader.
	*/
	hasStreamWindow(handle) {
		return this.windows.has(handle);
	}
	/** Drop the streaming window: no deadlines, every piece back to normal, sequential off. */
	clearStreamWindow(handle) {
		this.noteWindow(handle);
		this.mod._lt_torrent_clear_piece_deadlines(handle);
		const layout = this.filesByHandle.get(handle);
		if (layout) this.prioritizePieces(handle, new Uint8Array(layout.numPieces).fill(PRIORITY.normal));
		this.reissueReadDeadlines(handle);
		this.setSequential(handle, false);
	}
	/**
	* Top-priority + deadline the pieces covering one byte range, everything else back to normal.
	* This REPLACES any active stream window: it clears every deadline and rewrites the whole map.
	* To pull in a container header or a trailing index alongside playback, use read(), which only
	* adds deadlines. For playback itself use setStreamWindow.
	*/
	prioritizeRange(handle, fileIndex, offset, len) {
		const layout = this.filesByHandle.get(handle);
		const file = layout?.files[fileIndex];
		if (!layout || !file) return;
		const { pieceLength, numPieces } = layout;
		const want = Math.min(len, file.size - offset);
		if (want <= 0) return;
		const p0 = Math.max(0, Math.floor((file.offset + offset) / pieceLength));
		const p1 = Math.min(numPieces - 1, Math.floor((file.offset + offset + want - 1) / pieceLength));
		if (p1 < p0) return;
		const prios = new Uint8Array(numPieces).fill(PRIORITY.normal);
		for (let p = p0; p <= p1; p++) prios[p] = PRIORITY.top;
		this.noteWindow(handle);
		this.mod._lt_torrent_clear_piece_deadlines(handle);
		this.prioritizePieces(handle, prios);
		for (let p = p0; p <= p1; p++) this.mod._lt_torrent_set_piece_deadline(handle, p, (p - p0) * DEFAULT_DEADLINE_STEP_MS, 0, 0);
		this.reissueReadDeadlines(handle);
	}
	setSequential(handle, on) {
		this.mod._lt_torrent_set_sequential(handle, on ? 1 : 0, 0);
	}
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
	setFlags(handle, flags, mask) {
		this.mod._lt_torrent_set_flags(handle, flags >>> 0, mask >>> 0);
	}
	/** Convenience over {@link setFlags} for a single bit. */
	setFlag(handle, flag, on) {
		this.setFlags(handle, on ? flag : 0, flag);
	}
	/**
	* Announce to the trackers now instead of at the next interval.
	*
	* libtorrent rate limits this internally, so a caller wiring it to a button cannot turn a user's
	* impatience into a flood aimed at someone else's tracker.
	*/
	forceReannounce(handle) {
		this.mod._lt_torrent_force_reannounce(handle);
	}
	/**
	* Move a torrent within libtorrent's download queue.
	*
	* Only auto-managed torrents have a queue position at all; for anything else
	* {@link TorrentStatus.queuePosition} is -1 and this does nothing worth showing.
	*/
	moveInQueue(handle, where) {
		this.mod._lt_torrent_queue_position(handle, QUEUE_MOVE[where]);
	}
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
	setRateLimits({ download, upload, limitLocalPeers }) {
		const clamp = (value) => value == null ? -1 : Math.max(0, Math.floor(value));
		this.mod._lt_session_set_rate_limits(clamp(download), clamp(upload), limitLocalPeers == null ? -1 : limitLocalPeers ? 1 : 0);
	}
	/** Bytes per second, or 0 for unlimited. Per torrent, and separate from any relay-side metering. */
	setUploadLimit(handle, bytesPerSecond) {
		this.mod._lt_torrent_set_upload_limit(handle, Math.max(0, Math.floor(bytesPerSecond)));
	}
	setDownloadLimit(handle, bytesPerSecond) {
		this.mod._lt_torrent_set_download_limit(handle, Math.max(0, Math.floor(bytesPerSecond)));
	}
	setPieceDeadline(handle, piece, deadlineMs) {
		this.mod._lt_torrent_set_piece_deadline(handle, piece, deadlineMs, 0, 0);
	}
	/** Drops EVERY deadline on the torrent and leaves those pieces at priority 1, not the default 4.
	*  Re-apply priorities after calling this, never before. Deadlines held by an in-flight read()
	*  are re-placed, since that read is still waiting on them. */
	clearPieceDeadlines(handle) {
		this.mod._lt_torrent_clear_piece_deadlines(handle);
		this.reissueReadDeadlines(handle);
	}
	/** Retire one piece from the time-critical set, leaving the rest of the window alone. Like a
	*  clear, this also drops that piece to priority 1, so re-apply its priority afterwards. */
	resetPieceDeadline(handle, piece) {
		this.mod._lt_torrent_reset_piece_deadline(handle, piece);
	}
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
	cancelPieceRequests(handle, piece) {
		return this.mod._lt_torrent_cancel_piece_requests(handle, piece) === 0;
	}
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
	forgetPieces(handle, pieces) {
		const list = [...pieces];
		this.drainAlerts();
		const bf = this.bitfieldByHandle.get(handle);
		const hadAll = !!bf && this.hasPieces(handle, 0, bf.numPieces - 1);
		const m = this.mod;
		const ptr = m._malloc(list.length * 4 + 4);
		const busyPtr = ptr + list.length * 4;
		try {
			for (let i = 0; i < list.length; i++) m.HEAP32[(ptr >> 2) + i] = list[i] | 0;
			m.HEAP32[busyPtr >> 2] = 0;
			const forgotten = m._lt_torrent_forget_pieces(handle, ptr, list.length, busyPtr);
			if (forgotten < 0) return null;
			const busy = m.HEAP32[busyPtr >> 2];
			if (bf) {
				for (const p of list) if (p >= 0 && p < bf.numPieces) bf.pieces[p >> 3] &= ~(128 >> (p & 7));
			}
			const planned = hadAll && forgotten ? this.priosByHandle.get(handle) : void 0;
			if (planned) {
				for (const p of list) if (p >= 0 && p < planned.length) planned[p] = PRIORITY.skip;
				this.prioritizePieces(handle, planned);
			}
			return {
				forgotten,
				busy
			};
		} finally {
			m._free(ptr);
		}
	}
	/**
	* Positional priority map, one byte per piece from piece 0 (0=skip, 1=low, 4=default, 7=top).
	* A short array is padded out to the torrent's piece count from what this Session last wrote
	* (or the default 4), and a long one is truncated, so libtorrent always gets exactly one byte per
	* piece: it indexes this array by absolute piece number on its deadline bookkeeping path and
	* would read past a short one. No-op before the file layout is known.
	*/
	prioritizePieces(handle, prios) {
		const m = this.mod;
		const layout = this.filesByHandle.get(handle);
		if (!layout || !layout.numPieces) return;
		let view = prios;
		if (view.length !== layout.numPieces) {
			const full = new Uint8Array(layout.numPieces);
			const planned = this.priosByHandle.get(handle);
			if (planned) full.set(planned.subarray(0, layout.numPieces));
			else full.fill(PRIORITY.normal);
			full.set(view.subarray(0, layout.numPieces));
			view = full;
		}
		const ptr = m._malloc(view.length);
		m.HEAPU8.set(view, ptr);
		try {
			if (m._lt_torrent_prioritize_pieces(handle, ptr, view.length) === 0) this.priosByHandle.set(handle, Uint8Array.from(view, (v) => Math.min(v, PRIORITY.top)));
		} finally {
			m._free(ptr);
		}
	}
	/**
	* Sparse priority update: only the listed pieces change, every other piece keeps what it has.
	* Cheaper than rewriting the whole map, so this is the call for nudging a window rather than
	* replanning. Out-of-range indices are dropped. No-op before the file layout is known.
	*/
	prioritizePieceList(handle, entries) {
		const m = this.mod;
		const layout = this.filesByHandle.get(handle);
		if (!layout) return;
		const list = [...entries].filter((e) => e.piece >= 0 && e.piece < layout.numPieces);
		if (!list.length) return;
		const piecesPtr = m._malloc(list.length * 4);
		const priosPtr = m._malloc(list.length);
		try {
			const cached = this.priosByHandle.get(handle);
			for (let i = 0; i < list.length; i++) {
				const { piece, priority } = list[i];
				const clamped = Math.min(Math.max(priority, 0), PRIORITY.top);
				m.HEAP32[(piecesPtr >> 2) + i] = piece;
				m.HEAPU8[priosPtr + i] = clamped;
				if (cached && piece < cached.length) cached[piece] = clamped;
			}
			m._lt_torrent_prioritize_piece_list(handle, piecesPtr, priosPtr, list.length);
		} finally {
			m._free(piecesPtr);
			m._free(priosPtr);
		}
	}
	/**
	* Per-file priorities, one byte per file, same 0..7 encoding. This is how you skip the other
	* episodes in a pack. Send one byte for every file: libtorrent pads a short array with the
	* default 4, silently re-enabling the files you left off the end.
	*
	* Setting file priorities rewrites every piece priority to match, so any streaming window has to
	* be re-applied afterwards.
	*/
	setFilePriorities(handle, prios) {
		const m = this.mod;
		if (!prios.length) return;
		const ptr = m._malloc(prios.length);
		m.HEAPU8.set(prios, ptr);
		try {
			m._lt_torrent_prioritize_files(handle, ptr, prios.length);
		} finally {
			m._free(ptr);
		}
		this.priosByHandle.delete(handle);
	}
	/** One file's priority, leaving the others alone. Also rewrites that file's piece priorities.
	*  Works before metadata arrives; returns false if the index is out of range. */
	setFilePriority(handle, fileIndex, priority) {
		const ok = this.mod._lt_torrent_set_file_priority(handle, fileIndex, priority) === 0;
		if (ok) this.priosByHandle.delete(handle);
		return ok;
	}
	/** The piece priorities as last written through this Session, or null if none were, or if a
	*  file-priority call has since rewritten them out from under us. Reading them back out of
	*  libtorrent is not possible here: its getter is a synchronous call on an io_context that only
	*  runs while JS ticks, so it would deadlock. */
	piecePriorities(handle) {
		const p = this.priosByHandle.get(handle);
		return p ? Uint8Array.from(p) : null;
	}
	retainDeadlines(handle, p0, p1) {
		let refs = this.deadlineRefs.get(handle);
		if (!refs) this.deadlineRefs.set(handle, refs = /* @__PURE__ */ new Map());
		for (let p = p0; p <= p1; p++) refs.set(p, (refs.get(p) ?? 0) + 1);
	}
	releaseDeadlines(handle, p0, p1) {
		const refs = this.deadlineRefs.get(handle);
		if (!refs) return;
		const restore = [];
		const planned = this.priosByHandle.get(handle);
		for (let p = p0; p <= p1; p++) {
			const n = (refs.get(p) ?? 0) - 1;
			if (n > 0) {
				refs.set(p, n);
				continue;
			}
			refs.delete(p);
			if (this.windows.get(handle)?.has(p)) continue;
			this.mod._lt_torrent_reset_piece_deadline(handle, p);
			restore.push({
				piece: p,
				priority: planned?.[p] ?? PRIORITY.normal
			});
		}
		if (restore.length) this.prioritizePieceList(handle, restore);
		if (!refs.size) this.deadlineRefs.delete(handle);
	}
	reissueReadDeadlines(handle, keep = false) {
		const refs = this.deadlineRefs.get(handle);
		if (!refs) return;
		for (const piece of refs.keys()) this.mod._lt_torrent_set_piece_deadline(handle, piece, 0, Number(keep), 1);
	}
	/** Ask the engine to post a fresh status update (→ state_update record). */
	postStatus(handle) {
		this.mod._lt_torrent_post_status(handle);
	}
	/**
	* The torrent's identity as hex: 40 characters for v1 or a hybrid, 64 for a v2-only torrent.
	*
	* SIXTY-FIVE BYTES, not 41. `to_hex` writes twice the hash length plus a NUL, so a 32-byte v2 hash
	* needs 65, and the 41 this used to allocate was overrun by 24 bytes on every call for a torrent
	* carrying a v2 hash.
	*/
	infohash(handle) {
		return this.readHash(handle, this.mod._lt_torrent_infohash);
	}
	/** The v2 hash, for a hybrid or v2 torrent. Null for a v1-only one, which has none. */
	infohashV2(handle) {
		return this.readHash(handle, this.mod._lt_torrent_infohash_v2);
	}
	/**
	* The `ws` and `wss` trackers the torrent names, as written, each once: the ones libtorrent has
	* no use for, so {@link trackers} never lists them and the engine never contacts them. They are
	* for a caller that announces to them itself (`libtorrent-wasm/webtorrent`).
	*
	* Read from what the torrent was added from, so the list is there when the add returns. Resume
	* data from {@link saveResumeData} carries it, and a torrent added from that names them again.
	*/
	webSocketTrackers(handle) {
		const list = this.mod.UTF8ToString(this.mod._lt_torrent_ws_trackers(handle));
		return list ? list.split("\n") : [];
	}
	/**
	* Whether the torrent's metadata marks it private (BEP 27): its peers are to come from its own
	* trackers and nowhere else. Undefined while the engine has no metadata to ask, which is every
	* magnet until a peer has sent it, and every torrent until its add alert was pumped.
	*/
	isPrivate(handle) {
		const answer = this.mod._lt_torrent_private(handle);
		return answer < 0 ? void 0 : answer === 1;
	}
	readHash(handle, read) {
		const m = this.mod;
		const ptr = m._malloc(65);
		try {
			if (read.call(m, handle, ptr) !== 0) return null;
			return m.UTF8ToString(ptr);
		} finally {
			m._free(ptr);
		}
	}
	hasPieces(handle, p0, p1) {
		const bf = this.bitfieldByHandle.get(handle);
		if (!bf) return false;
		for (let p = p0; p <= p1; p++) {
			if (p < 0 || p >= bf.numPieces) return false;
			const byte = bf.pieces[p >> 3];
			if (byte === void 0 || (byte & 128 >> (p & 7)) === 0) return false;
		}
		return true;
	}
	awaitPieces(handle, p0, p1, opts) {
		const { signal } = opts;
		const timeoutMs = opts.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
		return new Promise((resolve, reject) => {
			let timer;
			let onAbort;
			const settle = (err) => {
				const i = this.pieceWaiters.indexOf(waiter);
				if (i < 0) return;
				this.pieceWaiters.splice(i, 1);
				if (timer !== void 0) clearTimeout(timer);
				if (onAbort && signal) signal.removeEventListener("abort", onAbort);
				if (err) reject(err);
				else resolve();
			};
			const waiter = {
				handle,
				p0,
				p1,
				settle
			};
			this.pieceWaiters.push(waiter);
			if (signal?.aborted) {
				settle(/* @__PURE__ */ new Error("read: aborted"));
				return;
			}
			if (timeoutMs > 0) timer = setTimeout(() => settle(/* @__PURE__ */ new Error(`read: pieces ${p0}-${p1} of handle ${handle} did not arrive within ${timeoutMs}ms`)), timeoutMs);
			if (signal) {
				onAbort = () => settle(/* @__PURE__ */ new Error("read: aborted"));
				signal.addEventListener("abort", onAbort, { once: true });
			}
		});
	}
	resolvePieceWaiters() {
		if (this.pieceWaiters.length === 0) return;
		for (const w of [...this.pieceWaiters]) if (this.hasPieces(w.handle, w.p0, w.p1)) w.settle();
	}
	failPieceWaiters(err, handle) {
		for (const w of [...this.pieceWaiters]) if (handle === void 0 || w.handle === handle) w.settle(err);
	}
	popAlerts() {
		this.drainAlerts();
		const out = this.textAlerts;
		this.textAlerts = [];
		return out;
	}
	drainAlerts() {
		const m = this.mod;
		m._lt_session_pump_alerts();
		const size = m._lt_alerts_size() >>> 0;
		if (!size) return;
		const start = m._lt_alerts_data() >>> 0;
		const view = new DataView(m.HEAPU8.buffer, start, size);
		const out = this.textAlerts;
		let off = 0;
		try {
			while (off + 8 <= size) {
				const type = view.getUint32(off, true);
				off += 4;
				const len = view.getUint32(off, true);
				off += 4;
				if (off + len > size) break;
				if (type === REC_TORRENT_READY) this.decodeTorrentReady(view, off);
				else if (type === REC_STATE_UPDATE) this.decodeStateUpdate(view, off);
				else if (type === REC_RESUME_DATA) this.decodeResumeData(view, off, len);
				else if (type === REC_PEERS) this.decodePeers(view, off);
				else if (type === REC_TRACKERS) this.decodeTrackers(view, off);
				else {
					const alert = {
						type,
						message: m.UTF8ToString(start + off, len)
					};
					this.observeReachability(alert.message);
					out.push(alert);
				}
				off += len;
			}
		} finally {
			m._lt_alerts_clear();
			this.resolvePieceWaiters();
		}
	}
	/**
	* Whether anything can reach this session. Read it, do not poll a socket for it.
	*
	* Updated as a side effect of popAlerts, so a caller that pumps alerts gets this for free and one
	* that does not gets an honestly empty answer. `listening` empty means no acceptor ever came up;
	* `inbound` zero with `listening` populated means the acceptor is up and nobody has dialled it,
	* which is the distinction that decides whether to look at the engine or at the network.
	*/
	reachable() {
		const port = this.shim()?.announced || this.reachability.port;
		const listeners = this.listeners();
		return {
			listening: { ...this.reachability.listening },
			listenFailed: [...this.reachability.listenFailed],
			inbound: this.reachability.inbound,
			inboundByTransport: { ...this.reachability.inboundByTransport },
			lastInbound: this.reachability.lastInbound,
			port,
			listeners,
			portOpen: port !== null && listeners.some((l) => l.up && l.port === port)
		};
	}
	/**
	* The shim's view of its own sockets, or an empty list when there is no shim to ask.
	*
	* Every read goes back to the fd table rather than to anything cached here, because the whole
	* point of these fields is that they change without an alert: a tunnel drops, `close` fires on a
	* socket in the shim, and nothing in the alert stream ever mentions it.
	*/
	listeners() {
		try {
			return this.shim()?.listeners?.() ?? [];
		} catch {
			return [];
		}
	}
	shim() {
		return this.mod.__FKN;
	}
	observeReachability(message) {
		const incoming = INCOMING_RE.exec(message);
		if (incoming) {
			const transport = incoming[2].toLowerCase();
			this.reachability.inbound++;
			this.reachability.inboundByTransport[transport] = (this.reachability.inboundByTransport[transport] ?? 0) + 1;
			this.reachability.lastInbound = {
				endpoint: incoming[1],
				transport,
				at: Date.now()
			};
			return;
		}
		const listening = LISTENING_RE.exec(message);
		if (listening) {
			this.reachability.listening[listening[1].toLowerCase()] = listening[2];
			return;
		}
		if (LISTEN_FAILED_RE.test(message) && this.reachability.listenFailed.length < 32) this.reachability.listenFailed.push(message);
	}
	/**
	* A length-prefixed UTF-8 string, as every variable-length field in the record stream is encoded.
	*
	* Decoded here rather than through the module's UTF8ToString because that takes a heap pointer
	* and stops at the first NUL, and none of these strings are terminated. A peer's client name in
	* particular is arbitrary bytes chosen by a stranger.
	*/
	readStr(view, off) {
		const len = view.getUint32(off, true);
		off += 4;
		return [utf8.decode(new Uint8Array(view.buffer, view.byteOffset + off, len)), off + len];
	}
	decodePeers(view, off) {
		const handle = view.getUint32(off, true);
		off += 4;
		const count = view.getUint32(off, true);
		off += 4;
		const peers = [];
		for (let i = 0; i < count; i++) {
			let endpoint, client;
			[endpoint, off] = this.readStr(view, off);
			[client, off] = this.readStr(view, off);
			const flags = view.getUint32(off, true);
			off += 4;
			const source = view.getUint32(off, true);
			off += 4;
			const connectionType = view.getUint32(off, true);
			off += 4;
			const downloadRate = view.getInt32(off, true);
			off += 4;
			const uploadRate = view.getInt32(off, true);
			off += 4;
			const payloadDownloadRate = view.getInt32(off, true);
			off += 4;
			const payloadUploadRate = view.getInt32(off, true);
			off += 4;
			const totalDownload = Number(view.getBigInt64(off, true));
			off += 8;
			const totalUpload = Number(view.getBigInt64(off, true));
			off += 8;
			const progress = view.getInt32(off, true) / 1e6;
			off += 4;
			const rtt = view.getInt32(off, true);
			off += 4;
			const numPieces = view.getInt32(off, true);
			off += 4;
			const requestsInFlight = view.getInt32(off, true);
			off += 4;
			const failCount = view.getInt32(off, true);
			off += 4;
			const stream = flags & PEER_FLAG.localConnection ? streamIndex(endpoint) : -1;
			peers.push({
				endpoint: stream < 0 ? endpoint : `webrtc:${stream}`,
				transport: stream >= 0 ? "webrtc" : flags & PEER_FLAG.utpSocket ? "utp" : "tcp",
				client,
				flags,
				source,
				connectionType,
				downloadRate,
				uploadRate,
				payloadDownloadRate,
				payloadUploadRate,
				totalDownload,
				totalUpload,
				progress,
				rtt,
				numPieces,
				requestsInFlight,
				failCount
			});
		}
		this.peersByHandle.set(handle, peers);
		this.resolveOne(this.peerWaiters, handle, peers);
	}
	decodeTrackers(view, off) {
		const handle = view.getUint32(off, true);
		off += 4;
		const count = view.getUint32(off, true);
		off += 4;
		const trackers = [];
		for (let i = 0; i < count; i++) {
			let url, message;
			[url, off] = this.readStr(view, off);
			[message, off] = this.readStr(view, off);
			const tier = view.getInt32(off, true);
			off += 4;
			const fails = view.getInt32(off, true);
			off += 4;
			const updating = view.getUint32(off, true) !== 0;
			off += 4;
			const verified = view.getUint32(off, true) !== 0;
			off += 4;
			const nextAnnounceIn = view.getInt32(off, true);
			off += 4;
			const seeders = view.getInt32(off, true);
			off += 4;
			const leechers = view.getInt32(off, true);
			off += 4;
			const downloaded = view.getInt32(off, true);
			off += 4;
			trackers.push({
				url,
				message,
				tier,
				fails,
				updating,
				verified,
				nextAnnounceIn,
				seeders,
				leechers,
				downloaded
			});
		}
		this.trackersByHandle.set(handle, trackers);
		this.resolveOne(this.trackerWaiters, handle, trackers);
	}
	decodeResumeData(view, off, len) {
		const handle = view.getUint32(off, true);
		const data = new Uint8Array(len - 4);
		data.set(new Uint8Array(view.buffer, view.byteOffset + off + 4, len - 4));
		this.resumeWaiters = this.resumeWaiters.filter((w) => {
			if (w.handle !== handle) return true;
			clearTimeout(w.timer);
			w.resolve(data);
			return false;
		});
	}
	decodeTorrentReady(view, off) {
		const dec = new TextDecoder();
		const handle = view.getUint32(off, true);
		off += 4;
		const storageIndex = view.getUint32(off, true);
		off += 4;
		const pieceLength = view.getUint32(off, true);
		off += 4;
		const numPieces = view.getUint32(off, true);
		off += 4;
		const totalSize = Number(view.getBigInt64(off, true));
		off += 8;
		const numFiles = view.getUint32(off, true);
		off += 4;
		const files = [];
		for (let i = 0; i < numFiles; i++) {
			const offset = Number(view.getBigInt64(off, true));
			off += 8;
			const size = Number(view.getBigInt64(off, true));
			off += 8;
			const pad = view.getUint8(off) === 1;
			off += 1;
			const pathLen = view.getUint32(off, true);
			off += 4;
			const path = dec.decode(new Uint8Array(view.buffer, view.byteOffset + off, pathLen));
			off += pathLen;
			files.push({
				path,
				size,
				offset,
				pad
			});
		}
		const contentSize = files.reduce((sum, file) => sum + (file.pad ? 0 : file.size), 0);
		this.filesByHandle.set(handle, {
			storageIndex,
			pieceLength,
			numPieces,
			totalSize,
			contentSize,
			files
		});
	}
	decodeStateUpdate(view, off) {
		const handle = view.getUint32(off, true);
		off += 4;
		const state = view.getInt32(off, true);
		off += 4;
		const totalDone = Number(view.getBigInt64(off, true));
		off += 8;
		const totalWanted = Number(view.getBigInt64(off, true));
		off += 8;
		const totalWantedDone = Number(view.getBigInt64(off, true));
		off += 8;
		const progress = view.getFloat32(off, true);
		off += 4;
		const downloadRate = view.getInt32(off, true);
		off += 4;
		const uploadRate = view.getInt32(off, true);
		off += 4;
		const numPeers = view.getInt32(off, true);
		off += 4;
		const numSeeds = view.getInt32(off, true);
		off += 4;
		const paused = view.getUint32(off, true) !== 0;
		off += 4;
		const autoManaged = view.getUint32(off, true) !== 0;
		off += 4;
		const sequential = view.getUint32(off, true) !== 0;
		off += 4;
		const flags = view.getUint32(off, true) >>> 0;
		off += 4;
		const allTimeDownload = Number(view.getBigInt64(off, true));
		off += 8;
		const allTimeUpload = Number(view.getBigInt64(off, true));
		off += 8;
		const sessionDownload = Number(view.getBigInt64(off, true));
		off += 8;
		const sessionUpload = Number(view.getBigInt64(off, true));
		off += 8;
		const sessionPayloadDownload = Number(view.getBigInt64(off, true));
		off += 8;
		const sessionPayloadUpload = Number(view.getBigInt64(off, true));
		off += 8;
		const wasted = Number(view.getBigInt64(off, true));
		off += 8;
		const swarmSeeds = view.getInt32(off, true);
		off += 4;
		const swarmPeers = view.getInt32(off, true);
		off += 4;
		const numConnections = view.getInt32(off, true);
		off += 4;
		const connectionsLimit = view.getInt32(off, true);
		off += 4;
		off += 4;
		const availability = view.getFloat32(off, true);
		off += 4;
		const activeSeconds = view.getInt32(off, true);
		off += 4;
		const seedingSeconds = view.getInt32(off, true);
		off += 4;
		const addedAt = Number(view.getBigInt64(off, true));
		off += 8;
		const completedAt = Number(view.getBigInt64(off, true));
		off += 8;
		const lastSeenComplete = Number(view.getBigInt64(off, true));
		off += 8;
		const hadIncoming = view.getUint32(off, true) !== 0;
		off += 4;
		let savePath;
		[savePath, off] = this.readStr(view, off);
		const queuePosition = view.getInt32(off, true);
		off += 4;
		const errorCode = view.getInt32(off, true);
		off += 4;
		const errorLen = view.getUint32(off, true);
		off += 4;
		const error = errorLen ? utf8.decode(new Uint8Array(view.buffer, view.byteOffset + off, errorLen)) : "";
		off += errorLen;
		const numPiecesTotal = view.getUint32(off, true);
		off += 4;
		const bitfieldBytes = view.getUint32(off, true);
		off += 4;
		const pieces = new Uint8Array(bitfieldBytes);
		pieces.set(new Uint8Array(view.buffer, view.byteOffset + off, bitfieldBytes));
		this.bitfieldByHandle.set(handle, {
			pieces,
			numPieces: numPiecesTotal
		});
		let numPiecesHave = 0;
		for (let i = 0; i < bitfieldBytes; i++) {
			let b = pieces[i];
			while (b) {
				numPiecesHave += b & 1;
				b >>= 1;
			}
		}
		this.statusByHandle.set(handle, {
			state,
			progress,
			totalDone,
			totalWanted,
			totalWantedDone,
			downloadRate,
			uploadRate,
			numPeers,
			numSeeds,
			numPiecesTotal,
			numPiecesHave,
			paused,
			autoManaged,
			sequential,
			flags,
			queuePosition,
			errorCode,
			error,
			allTimeDownload,
			allTimeUpload,
			sessionDownload,
			sessionUpload,
			sessionPayloadDownload,
			sessionPayloadUpload,
			wasted,
			swarmSeeds,
			swarmPeers,
			numConnections,
			connectionsLimit,
			availability,
			activeSeconds,
			seedingSeconds,
			addedAt,
			completedAt,
			lastSeenComplete,
			hadIncoming,
			savePath,
			hasMetadata: state !== TORRENT_STATE.downloadingMetadata
		});
	}
	async *alerts() {
		while (!this.destroyed) {
			for (const a of this.popAlerts()) yield a;
			await new Promise((r) => setTimeout(r, 100));
		}
	}
	/** Set by createSession once the relay reservation has settled. */
	setReservedPort(port) {
		this.reachability.port = port;
	}
	tick() {
		if (this.destroyed) return;
		this.mod._lt_session_tick();
		if (this.pieceWaiters.length) {
			const waiting = new Set(this.pieceWaiters.map((w) => w.handle));
			for (const h of waiting) this.mod._lt_torrent_post_status(h);
		}
	}
	/**
	* Ends the session within the call. Asked from inside the engine's tick, from a storage method or a
	* host hook the tick called, it ends the session once that tick has returned, before anything else
	* runs, since the tick goes on using the session after the call.
	*/
	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		if (this.fallbackTimer != null) clearInterval(this.fallbackTimer);
		this.failPieceWaiters(/* @__PURE__ */ new Error("read: session destroyed"));
		this.pieceWaiters = [];
		for (const w of this.resumeWaiters) {
			clearTimeout(w.timer);
			w.reject(/* @__PURE__ */ new Error("save_resume_data: session destroyed"));
		}
		this.resumeWaiters = [];
		this.deadlineRefs.clear();
		this.priosByHandle.clear();
		this.handles.clear();
		for (const address of [...this.streams.keys()]) this.dropStream(address, "the session was destroyed");
		const teardown = () => this.mod.__FKN?.teardown?.();
		if (!this.mod._lt_session_destroy()) teardown();
		else queueMicrotask(() => {
			this.mod._lt_session_destroy();
			teardown();
		});
	}
};
var RESERVE_TIMEOUT_MS = 8e3;
/**
* Whether a listen was refused because the relay session has no signed-in account (WebVPN's
* AUTH_REQUIRED, 5). Only an error's name and message cross @fkn/lib's broker realm, so the message
* is the signal; a direct @webvpn/net host also carries the code. The shim reads it off the host.
*/
var listenNeedsAccount = (err) => String(err?.message).includes("listening needs a signed-in account") || err?.name === "WebVpnError" && err?.code === 5 || err?.code === "AUTH_REQUIRED";
var shut = (s) => {
	try {
		s?.close();
	} catch {}
};
/**
* Bind one socket and hand it back once it is listening, or null on refusal or silence, after
* telling `refused` the error, if there was one.
*
* `settled` is what makes the hand-off safe. The 'error' listener stays attached to a socket that
* succeeds, and errors are ordinary later in its life (a dropped tunnel arrives as one), so without
* the guard this closes a socket the shim has already adopted and is relying on.
*/
var bindOne = (make, start, refused) => new Promise((resolve) => {
	let sock;
	try {
		sock = make();
	} catch {
		resolve(null);
		return;
	}
	if (!sock || typeof sock.on !== "function") {
		resolve(null);
		return;
	}
	let settled = false;
	const fail = (err) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		shut(sock);
		refused?.(err);
		resolve(null);
	};
	const timer = setTimeout(fail, RESERVE_TIMEOUT_MS);
	sock.on("listening", () => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve(sock);
	});
	sock.on("error", fail);
	try {
		start(sock);
	} catch (e) {
		fail(e);
	}
});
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
async function reserveListenPort(net, dgram, attempts = 4) {
	try {
		return await reserve(net, dgram, attempts);
	} catch {
		return null;
	}
}
async function reserve(net, dgram, attempts) {
	for (let attempt = 0; attempt < attempts; attempt++) {
		const udp = await bindOne(() => dgram.createSocket({ type: "udp4" }), (s) => s.bind(0, "0.0.0.0"));
		if (!udp) return null;
		const port = udp.address?.()?.port;
		if (!port) {
			shut(udp);
			return null;
		}
		let refusal;
		const server = await bindOne(() => net.createServer(), (s) => s.listen(port, "0.0.0.0"), (err) => {
			refusal = err;
		});
		const granted = server ? server.address?.()?.port : void 0;
		const matched = !!server && granted === port;
		if (server && !matched) shut(server);
		if (!matched) {
			if (listenNeedsAccount(refusal)) return {
				port,
				server: null,
				udp,
				backlog: [],
				adopted: false,
				authRequired: true
			};
			if (attempt < attempts - 1) {
				shut(udp);
				continue;
			}
			return {
				port,
				server: null,
				udp,
				backlog: [],
				adopted: false
			};
		}
		const reservation = {
			port,
			server,
			udp,
			backlog: [],
			adopted: false
		};
		server.on("connection", (sock) => {
			if (!reservation.adopted) reservation.backlog.push(sock);
		});
		return reservation;
	}
	return null;
}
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
function offlineHost() {
	const connect = () => {
		let refuse;
		queueMicrotask(() => refuse?.(Object.assign(/* @__PURE__ */ new Error("offline host: connection refused"), { code: "ECONNREFUSED" })));
		return {
			on(event, listener) {
				if (event === "error") refuse = listener;
			},
			write: () => true,
			destroy() {}
		};
	};
	return {
		net: {
			connect,
			createServer: () => ({
				on() {},
				listen() {},
				close() {}
			})
		},
		dgram: { createSocket: () => ({
			on() {},
			bind() {},
			send() {},
			close() {}
		}) },
		dnsLookup: async () => void 0
	};
}
async function createSession(options) {
	const factory = options.moduleFactory ?? (await import("./libtorrent.js")).default;
	const host = {
		net: options.net,
		dgram: options.dgram,
		storage: options.storage ?? null,
		debug: options.debug ?? false,
		dnsLookup: options.dnsLookup,
		listenNeedsAccount
	};
	const reserving = options.reserveListenPort === false ? Promise.resolve(null) : reserveListenPort(options.net, options.dgram);
	const mod = await factory({ fkn: host });
	mod._lt_set_log(options.debug ? 1 : 0);
	const prebound = await reserving;
	if (prebound) {
		host.prebound = prebound;
		mod._lt_set_listen_port(prebound.port);
		if (!prebound.server && options.debug) console.warn(`[fkn] reserved udp ${prebound.port} but no matching tcp listener: inbound uTP works, inbound TCP is dark`);
	} else if (options.debug) console.warn("[fkn] nothing reserved: the announced port is not one anyone can reach");
	let session;
	try {
		session = new Session(mod, options);
	} catch (e) {
		if (prebound && !prebound.adopted) {
			shut(prebound.server);
			shut(prebound.udp);
		}
		throw e;
	}
	session.setReservedPort(prebound ? prebound.port : null);
	return session;
}
//#endregion
export { PEER_FLAG, PEER_SOURCE, PRIORITY, QUEUE_MOVE, Session, TORRENT_FLAG, TORRENT_STATE, createSession, offlineHost, reserveListenPort };
