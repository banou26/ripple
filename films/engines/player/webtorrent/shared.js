var SEND_LOW = 262144;
/** The largest piece of a write sent as one message. */
var SLICE = 16384;
var CUT_SHORT_MS = 5e3;
/**
* A `PeerStream` over any transport that can take bytes and be closed. The transport calls `push`, `drained` and `end`.
* One over a data channel is `paced` (see `PeerStreamSocket`).
*/
var Stream = class {
	sink;
	paced;
	backpressure = true;
	listeners = /* @__PURE__ */ new Map();
	held = [];
	heldBytes = 0;
	ended = false;
	heard = false;
	openedAt = Date.now();
	destroyedAfter = null;
	constructor(sink, paced = false) {
		this.sink = sink;
		this.paced = paced;
	}
	on(event, listener) {
		const listeners = this.listeners.get(event);
		if (listeners) listeners.push(listener);
		else this.listeners.set(event, [listener]);
		if (event === "data" && this.held) {
			const held = this.held;
			this.held = null;
			for (const bytes of held) listener(bytes);
		}
		if (this.ended && (event === "end" || event === "close")) queueMicrotask(listener);
		if (this.ended instanceof Error && event === "error") {
			const error = this.ended;
			queueMicrotask(() => listener(error));
		}
		return this;
	}
	/** How many listeners an event has. Zero for `data` means nothing reads the stream yet. */
	listenerCount(event) {
		return this.listeners.get(event)?.length ?? 0;
	}
	/**
	* It has ended and the remote never sent a byte, whichever end closed it. A stream its reader let go without
	* ever reading it does not count, nor one its reader destroyed in its first 5 s: neither says anything about
	* the remote.
	*/
	get silent() {
		if (this.ended === false || this.heard) return false;
		return this.destroyedAfter === null || this.listenerCount("data") > 0 && this.destroyedAfter >= CUT_SHORT_MS;
	}
	write(bytes) {
		return this.ended ? true : this.sink.write(bytes);
	}
	destroy() {
		if (this.ended) return;
		this.ended = true;
		this.destroyedAfter = Date.now() - this.openedAt;
		this.held = null;
		this.sink.close();
	}
	/** Bytes from the remote. */
	push(bytes) {
		if (this.ended) return;
		this.heard = true;
		if (!this.held) return this.emit("data", bytes);
		this.heldBytes += bytes.length;
		if (this.heldBytes > 1048576) {
			this.end(/* @__PURE__ */ new Error(`${this.heldBytes} bytes arrived before anything read the stream`));
			this.sink.close();
			return;
		}
		this.held.push(bytes);
	}
	/** The transport took everything written so far. */
	drained() {
		if (!this.ended) this.emit("drain");
	}
	/** The transport is gone, with an error when it failed. */
	end(error) {
		if (this.ended) return;
		this.ended = error ?? true;
		if (error) this.emit("error", error);
		this.emit("end");
		this.emit("close");
	}
	emit(event, argument) {
		for (const listener of this.listeners.get(event) ?? []) listener(argument);
	}
};
//#endregion
//#region src/webtorrent/links.ts
/** The STUN host the owner chose, the one qBittorrent, libtorrent and WebTorrent use. Nothing asks it unless a caller passes it. */
var DEFAULT_ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];
var GATHER_CAP_MS = 3e3;
/**
* `offer` and `answer` reject with this when the class would not make a connection: there is no slot now
* (Chromium allows 500 a page), which says nothing about a later try.
*/
var LinksFull = class extends Error {};
/**
* The `Gathered` used unless a caller passes one: gathering complete, `REFLEXIVE_GRACE_MS` after the first
* reflexive candidate, or `GATHER_CAP_MS`, whichever is first. Its timers run in the thread that calls it.
*/
var gatherCap = ({ reflexive, complete }) => new Promise((resolve) => {
	let grace;
	let settled = false;
	const done = () => {
		settled = true;
		clearTimeout(cap);
		clearTimeout(grace);
		resolve();
	};
	const cap = setTimeout(done, GATHER_CAP_MS);
	complete.then(done);
	reflexive.then(() => {
		if (!settled) grace ??= setTimeout(done, 300);
	});
});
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
var rtcLinks = ({ RTCPeerConnection, iceServers = [] }) => {
	const connections = /* @__PURE__ */ new WeakMap();
	const negotiate = async (gathered, describe) => {
		let pc;
		try {
			pc = new RTCPeerConnection({ iceServers });
		} catch (cause) {
			throw new LinksFull("no connection could be made", { cause });
		}
		let channel = null;
		let stream = null;
		let closed = false;
		let queue = [];
		let sent = 0;
		let waiting = false;
		let slice = SLICE;
		let stepping = 0;
		let steppedAt = 0;
		const shut = () => {
			if (stepping) return;
			const close = () => {
				try {
					pc.close();
				} catch {}
			};
			if (Date.now() - steppedAt > 5) close();
			else setTimeout(close, 5);
		};
		/** One signalling step. A link that ends meanwhile closes its connection once the step has settled. */
		const step = async (taken) => {
			stepping++;
			try {
				return await taken;
			} finally {
				stepping--;
				steppedAt = Date.now();
				if (closed) shut();
			}
		};
		const release = () => {
			closed = true;
			queue = [];
			pc.onicecandidate = pc.onicegatheringstatechange = pc.onconnectionstatechange = pc.ondatachannel = null;
			if (channel) {
				channel.onopen = channel.onmessage = channel.onclose = channel.onerror = channel.onbufferedamountlow = null;
				try {
					channel.close();
				} catch {}
			}
			shut();
		};
		const end = (error) => {
			if (closed) return;
			release();
			stream?.end(error);
			link.onclose?.();
		};
		const pump = () => {
			try {
				while (queue.length && channel.bufferedAmount < 1048576) {
					const bytes = queue[0];
					const piece = bytes.subarray(sent, sent + slice);
					channel.send(piece);
					sent += piece.length;
					if (sent >= bytes.length) {
						queue.shift();
						sent = 0;
					}
				}
			} catch (cause) {
				end(new Error("the data channel refused a message", { cause }));
			}
		};
		const opened = () => {
			if (stream || closed) return;
			const limit = pc.sctp?.maxMessageSize ?? 0;
			if (limit > 0 && limit < 16384) slice = limit;
			stream = new Stream({
				write: (bytes) => {
					queue.push(bytes);
					pump();
					if (!queue.length) return true;
					waiting = true;
					return false;
				},
				close: () => end()
			}, true);
			link.onopen?.(stream);
		};
		const attach = (made) => {
			channel = made;
			made.binaryType = "arraybuffer";
			made.bufferedAmountLowThreshold = SEND_LOW;
			made.onopen = opened;
			made.onmessage = ({ data }) => {
				opened();
				if (data instanceof ArrayBuffer) stream?.push(new Uint8Array(data));
				else if (ArrayBuffer.isView(data)) stream?.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
				else end(/* @__PURE__ */ new Error("a message that is not bytes"));
			};
			made.onclose = () => end();
			made.onerror = () => end(/* @__PURE__ */ new Error("the data channel failed"));
			made.onbufferedamountlow = () => {
				pump();
				if (waiting && !queue.length) {
					waiting = false;
					stream?.drained();
				}
			};
			if (made.readyState === "open") opened();
		};
		const link = {
			onopen: null,
			onclose: null,
			accept: async (remoteSdp) => {
				if (closed) throw new Error("the link is closed");
				try {
					await step(pc.setRemoteDescription({
						type: "answer",
						sdp: remoteSdp
					}));
				} catch (error) {
					end();
					throw error;
				}
			},
			close: () => {
				if (closed) return;
				release();
				stream?.end();
			}
		};
		connections.set(link, pc);
		let reflexive;
		let complete;
		const gathering = {
			reflexive: new Promise((resolve) => {
				reflexive = resolve;
			}),
			complete: new Promise((resolve) => {
				complete = resolve;
			})
		};
		pc.onicecandidate = ({ candidate }) => {
			if (!candidate?.candidate) complete();
			else if (/ typ srflx\b/.test(candidate.candidate)) reflexive();
		};
		pc.onicegatheringstatechange = () => {
			if (pc.iceGatheringState === "complete") complete();
		};
		pc.onconnectionstatechange = () => {
			if (pc.connectionState === "failed") end();
		};
		try {
			await describe(pc, attach, step);
			if (pc.iceGatheringState === "complete") complete();
			await gathered(gathering);
			const sdp = pc.localDescription?.sdp;
			if (closed || !sdp) throw new Error("the connection closed before it had a description");
			return {
				sdp,
				link
			};
		} catch (error) {
			link.close();
			throw error;
		}
	};
	return {
		offer: (gathered = gatherCap) => negotiate(gathered, async (pc, attach, step) => {
			attach(pc.createDataChannel("webtorrent"));
			await step(pc.setLocalDescription(await step(pc.createOffer())));
		}),
		answer: (remoteSdp, gathered = gatherCap) => negotiate(gathered, async (pc, attach, step) => {
			pc.ondatachannel = ({ channel }) => attach(channel);
			await step(pc.setRemoteDescription({
				type: "offer",
				sdp: remoteSdp
			}));
			await step(pc.setLocalDescription(await step(pc.createAnswer())));
		}),
		remoteAddress: (link) => connections.get(link)?.sctp?.transport.iceTransport.getSelectedCandidatePair()?.remote.address || void 0
	};
};
//#endregion
//#region src/webtorrent/page.ts
var MAX_UNTAKEN = 33554432;
var copy = (bytes) => new Uint8Array(bytes).buffer;
var whole = (bytes) => bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer ? bytes.buffer : copy(bytes);
/**
* The page half: makes the browser's peer connections for the engine worker and carries their bytes.
*
* It holds no limit and no knowledge of torrents, and its one timer is the `CLOSE_AFTER_STEP_MS` a connection
* is kept before it is closed: a page that is hidden runs its timers late, so every decision is the worker's,
* and a late timer only closes a connection later. It drops every reference to a connection once its link
* ended and that timer ran. Returns the function that closes every link and stops listening.
*/
var servePeerLinks = (port, options) => {
	const links = rtcLinks(options);
	const served = /* @__PURE__ */ new Map();
	const post = (message, transfer = []) => port.postMessage(message, transfer);
	/** Tells the worker how many of its bytes the channel has taken since the last time. */
	const acknowledge = (id, entry) => {
		post({
			t: "ack",
			id,
			bytes: entry.owed
		});
		entry.owed = 0;
	};
	/** A link ended by itself: the page keeps nothing of it, and the worker is told how it ended. */
	const ended = (id, message) => {
		served.delete(id);
		post(message);
	};
	const serve = async (id, make) => {
		let flush;
		const flushed = new Promise((resolve) => {
			flush = resolve;
		});
		const entry = {
			flush,
			owed: 0,
			unread: 0
		};
		served.set(id, entry);
		const gathered = ({ reflexive, complete }) => {
			reflexive.then(() => post({
				t: "candidate",
				id,
				last: false
			}));
			complete.then(() => post({
				t: "candidate",
				id,
				last: true
			}));
			return flushed;
		};
		try {
			const { sdp, link } = await make(gathered);
			if (served.get(id) !== entry) return link.close();
			entry.link = link;
			link.onopen = (stream) => {
				entry.stream = stream;
				stream.on("drain", () => acknowledge(id, entry));
				stream.on("data", (bytes) => {
					const buffer = whole(bytes);
					entry.unread += buffer.byteLength;
					post({
						t: "data",
						id,
						bytes: buffer
					}, [buffer]);
					if (entry.unread > MAX_UNTAKEN) stream.destroy();
				});
				post({
					t: "open",
					id
				});
			};
			link.onclose = () => ended(id, {
				t: "closed",
				id
			});
			post({
				t: "sdp",
				id,
				sdp
			});
		} catch (error) {
			ended(id, {
				t: "failed",
				id,
				full: error instanceof LinksFull,
				reason: String(error)
			});
		}
	};
	port.onmessage = ({ data: message }) => {
		if (message.t === "offer") return void serve(message.id, (gathered) => links.offer(gathered));
		if (message.t === "answer") return void serve(message.id, (gathered) => links.answer(message.sdp, gathered));
		const entry = served.get(message.id);
		if (!entry) return;
		if (message.t === "flush") entry.flush();
		else if (message.t === "accept") entry.link?.accept(message.sdp).catch(() => {});
		else if (message.t === "ack") entry.unread -= message.bytes;
		else if (message.t === "data") {
			entry.owed += message.bytes.byteLength;
			if (entry.stream?.write(new Uint8Array(message.bytes))) acknowledge(message.id, entry);
		} else if (message.t === "close") {
			served.delete(message.id);
			entry.flush();
			entry.link?.close();
		}
	};
	return () => {
		port.onmessage = null;
		for (const entry of served.values()) {
			entry.flush();
			entry.link?.close();
		}
		served.clear();
	};
};
/**
* The worker half: the links interface over the port whose other end `servePeerLinks` holds.
*
* A stream's `write` returns false once `SEND_HIGH` bytes wait for the page to pass them to the channel, and
* `drain` follows at `SEND_LOW`. `remoteAddress` is always undefined: the page does not send addresses over.
*/
var pageLinks = (port) => {
	const pending = /* @__PURE__ */ new Map();
	const open = /* @__PURE__ */ new Map();
	let next = 0;
	const post = (message, transfer = []) => port.postMessage(message, transfer);
	const request = (message) => new Promise((resolve, reject) => {
		const id = next++;
		let reflexive;
		let complete;
		const gathering = {
			reflexive: new Promise((done) => {
				reflexive = done;
			}),
			complete: new Promise((done) => {
				complete = done;
			})
		};
		pending.set(id, {
			resolve,
			reject,
			reflexive,
			complete
		});
		post(message(id));
		gatherCap(gathering).then(() => {
			if (pending.has(id)) post({
				t: "flush",
				id
			});
		});
	});
	const finish = (id, notify) => {
		const entry = open.get(id);
		if (!entry) return;
		open.delete(id);
		entry.stream?.end();
		if (notify) entry.link.onclose?.();
	};
	const made = (id) => {
		const link = {
			onopen: null,
			onclose: null,
			accept: async (sdp) => post({
				t: "accept",
				id,
				sdp
			}),
			close: () => {
				post({
					t: "close",
					id
				});
				finish(id, false);
			}
		};
		open.set(id, {
			link,
			unsent: 0,
			waiting: false
		});
		return link;
	};
	port.onmessage = ({ data: message }) => {
		const { id } = message;
		const asked = pending.get(id);
		if (message.t === "candidate") return message.last ? asked?.complete() : asked?.reflexive();
		if (message.t === "sdp" || message.t === "failed") {
			pending.delete(id);
			asked?.complete();
			if (message.t === "sdp") asked?.resolve({
				sdp: message.sdp,
				link: made(id)
			});
			else asked?.reject(message.full ? new LinksFull(message.reason) : new Error(message.reason));
			return;
		}
		const entry = open.get(id);
		if (!entry) return;
		if (message.t === "open") {
			entry.stream = new Stream({
				write: (bytes) => {
					for (let at = 0; at < bytes.length; at += SLICE) {
						const slice = copy(bytes.subarray(at, at + SLICE));
						post({
							t: "data",
							id,
							bytes: slice
						}, [slice]);
					}
					entry.unsent += bytes.length;
					if (entry.unsent < 1048576) return true;
					entry.waiting = true;
					return false;
				},
				close: () => {
					post({
						t: "close",
						id
					});
					finish(id, true);
				}
			}, true);
			entry.link.onopen?.(entry.stream);
		} else if (message.t === "data") {
			post({
				t: "ack",
				id,
				bytes: message.bytes.byteLength
			});
			entry.stream?.push(new Uint8Array(message.bytes));
		} else if (message.t === "ack") {
			entry.unsent -= message.bytes;
			if (entry.waiting && entry.unsent <= 262144) {
				entry.waiting = false;
				entry.stream?.drained();
			}
		} else if (message.t === "closed") finish(id, true);
	};
	return {
		offer: () => request((id) => ({
			t: "offer",
			id
		})),
		answer: (sdp) => request((id) => ({
			t: "answer",
			id,
			sdp
		})),
		remoteAddress: () => void 0
	};
};
//#endregion
export { rtcLinks as a, LinksFull as i, servePeerLinks as n, Stream as o, DEFAULT_ICE_SERVERS as r, pageLinks as t };
