import { createSyncAccessHandle } from "@banou/ponyfill/file-system";
//#region src/opfs.ts
var STORAGE_NO_ERROR = 0;
var STORAGE_NEED_FULL_CHECK = 2;
var OPFSStorage = class {
	storages = /* @__PURE__ */ new Map();
	opened = /* @__PURE__ */ new Map();
	onNewStorage(id, savePath, files) {
		const open = (async () => {
			const rootDir = await ensureDirRecursive(await navigator.storage.getDirectory(), savePath.replace(/^\/+/, ""));
			this.storages.set(id, {
				rootDir,
				files: /* @__PURE__ */ new Map(),
				opening: /* @__PURE__ */ new Map(),
				fileMeta: files
			});
		})();
		this.opened.set(id, open);
		open.then(() => {
			if (this.opened.get(id) === open) this.opened.delete(id);
		}, () => {});
		return open;
	}
	async onRemoveStorage(id) {
		this.opened.delete(id);
		const e = this.storages.get(id);
		if (!e) return;
		for (const h of e.files.values()) try {
			h.close();
		} catch (e) {}
		this.storages.delete(id);
	}
	read(id, fileIndex, offset, len) {
		const handleOrPromise = this.openFile(id, fileIndex);
		const doRead = (handle) => {
			const out = new Uint8Array(len);
			const read = handle.read(out, { at: offset });
			if (read < len) out.fill(0, read);
			return out;
		};
		if (handleOrPromise instanceof Promise) return handleOrPromise.then(doRead);
		return doRead(handleOrPromise);
	}
	write(id, fileIndex, offset, bytes) {
		const handleOrPromise = this.openFile(id, fileIndex);
		const doWrite = (handle) => {
			try {
				const wrote = handle.write(bytes, { at: offset });
				if (wrote < bytes.length) {
					console.error("[opfs] short write", {
						id,
						fileIndex,
						offset,
						want: bytes.length,
						wrote
					});
					throw new Error("short write");
				}
			} catch (e) {
				console.error("[opfs] write failed", {
					id,
					fileIndex,
					offset,
					len: bytes.length,
					err: String(e),
					errName: e?.name,
					errMsg: e?.message,
					isView: ArrayBuffer.isView(bytes),
					bytesType: Object.prototype.toString.call(bytes)
				});
				throw e;
			}
		};
		if (handleOrPromise instanceof Promise) return handleOrPromise.then(doWrite).catch((e) => {
			if (e?.name !== "AbortError") console.error("[opfs] openFile failed", {
				id,
				fileIndex,
				err: String(e)
			});
			throw e;
		});
		return doWrite(handleOrPromise);
	}
	async release(id) {
		const e = this.storages.get(id);
		if (!e) return;
		for (const h of e.files.values()) try {
			h.flush();
			h.close();
		} catch (e) {}
		e.files.clear();
	}
	async stop(id) {
		return this.release(id);
	}
	async check(id) {
		let openFailed = false;
		await this.opened.get(id)?.catch(() => {
			openFailed = true;
		});
		if (openFailed) return 2;
		const e = this.storages.get(id);
		if (!e) return 0;
		await this.release(id);
		for (const meta of e.fileMeta) if (await this.hasBytes(e, meta.path)) return 2;
		return 0;
	}
	async hasBytes(e, path) {
		const segments = path.split("/").filter(Boolean);
		const name = segments.pop();
		if (!name) return false;
		let dir = e.rootDir;
		try {
			for (const s of segments) dir = await dir.getDirectoryHandle(s);
			return (await (await dir.getFileHandle(name)).getFile()).size > 0;
		} catch (err) {
			return err?.name !== "NotFoundError";
		}
	}
	async deleteFiles(id, _flags) {
		const e = this.storages.get(id);
		if (!e) return;
		while (e.opening.size) await Promise.allSettled(e.opening.values());
		for (const h of e.files.values()) try {
			h.close();
		} catch {}
		e.files.clear();
		for (const meta of e.fileMeta) {
			const segments = meta.path.split("/").filter(Boolean);
			const name = segments.pop();
			if (!name) continue;
			let dir = e.rootDir;
			for (const s of segments) try {
				dir = await dir.getDirectoryHandle(s);
			} catch {
				dir = null;
				break;
			}
			if (dir) try {
				await dir.removeEntry(name);
			} catch {}
		}
	}
	openFile(id, fileIndex) {
		const e = this.storages.get(id);
		if (!e) throw new Error(`unknown storage ${id}`);
		const cached = e.files.get(fileIndex);
		if (cached) return cached;
		const pending = e.opening.get(fileIndex);
		if (pending) return pending;
		const p = this.openFileSlow(id, fileIndex);
		e.opening.set(fileIndex, p);
		const settled = () => {
			e.opening.delete(fileIndex);
		};
		p.then(settled, settled);
		return p;
	}
	async openFileSlow(id, fileIndex) {
		const e = this.storages.get(id);
		const meta = e.fileMeta[fileIndex];
		if (!meta) throw new Error(`unknown file ${fileIndex}`);
		const segments = meta.path.split("/").filter(Boolean);
		const name = segments.pop();
		let dir = e.rootDir;
		for (const s of segments) dir = await dir.getDirectoryHandle(s, { create: true });
		const h = await createSyncAccessHandle(await dir.getFileHandle(name, { create: true }));
		if (this.storages.get(id) !== e) {
			h.close();
			throw new DOMException(`storage ${id} is gone`, "AbortError");
		}
		e.files.set(fileIndex, h);
		return h;
	}
};
async function ensureDirRecursive(root, path) {
	if (!path) return root;
	let dir = root;
	for (const seg of path.split("/").filter(Boolean)) dir = await dir.getDirectoryHandle(seg, { create: true });
	return dir;
}
//#endregion
export { OPFSStorage, STORAGE_NEED_FULL_CHECK, STORAGE_NO_ERROR };
