// Keeps the latest recording in IndexedDB so that a reload, a crash or a
// closed tab does not lose the measurement. localStorage is far too small:
// one second at full rate is half a megabyte.
import { CHUNK_SIZE, Chunk, Recording } from './recording.js';

const DB_NAME = 'nampio';
const DB_VERSION = 1;
const FLUSH_INTERVAL_MS = 2000;

function request(req) {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function finished(tx) {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
	});
}

function open() {
	return new Promise((resolve, reject) => {
		if (!globalThis.indexedDB) return reject(new Error('IndexedDB is not available'));
		const req = indexedDB.open(DB_NAME, DB_VERSION);
		req.onupgradeneeded = () => {
			req.result.createObjectStore('meta');
			req.result.createObjectStore('chunks');
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
		req.onblocked = () => reject(new Error('Storage is blocked by another tab'));
	});
}

export class RecordingStore {
	#db = null;
	#recording = null;
	#saved = []; // number of samples stored per chunk
	#timer = null;
	#queue = Promise.resolve();
	#failed = false;

	/** @param {(error: Error) => void} onError called once if saving stops working */
	constructor(onError = () => {}) {
		this.onError = onError;
	}

	/** Start mirroring a recording; replaces whatever was stored before. */
	attach(recording) {
		clearInterval(this.#timer);
		this.#recording = recording;
		this.#saved = [];
		this.#failed = false;
		this.#enqueue(async (db) => {
			const tx = db.transaction(['meta', 'chunks'], 'readwrite');
			tx.objectStore('meta').clear();
			tx.objectStore('chunks').clear();
			await finished(tx);
		});
		this.#timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
	}

	/** Continue mirroring a recording that was just restored. */
	adopt(recording) {
		clearInterval(this.#timer);
		this.#recording = recording;
		this.#saved = recording.chunks.map((c) => c.length);
		this.#failed = false;
	}

	/** Forget the stored recording. */
	clear() {
		clearInterval(this.#timer);
		this.#recording = null;
		this.#saved = [];
		return this.#enqueue(async (db) => {
			const tx = db.transaction(['meta', 'chunks'], 'readwrite');
			tx.objectStore('meta').clear();
			tx.objectStore('chunks').clear();
			await finished(tx);
		});
	}

	/** Go on mirroring a recording that gets more samples. */
	resume(recording) {
		if (recording !== this.#recording || this.#failed) return this.attach(recording);
		clearInterval(this.#timer);
		this.#timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
	}

	/** Stop the periodic flush after writing the rest. */
	async finish() {
		clearInterval(this.#timer);
		this.#timer = null;
		await this.flush();
	}

	flush() {
		const recording = this.#recording;
		if (!recording || this.#failed) return this.#queue;
		return this.#enqueue(async (db) => {
			if (recording !== this.#recording) return;
			const tx = db.transaction(['meta', 'chunks'], 'readwrite');
			const store = tx.objectStore('chunks');
			const lengths = recording.chunks.map((c) => c.length);
			lengths.forEach((length, i) => {
				if (this.#saved[i] === length) return;
				const chunk = recording.chunks[i];
				store.put({ current: chunk.current.slice(0, length), logic: chunk.logic.slice(0, length) }, i);
			});
			tx.objectStore('meta').put(
				{ meta: recording.meta, events: recording.events, lost: recording.lost, chunks: lengths.length },
				'latest',
			);
			await finished(tx);
			this.#saved = lengths;
		});
	}

	/** Load the stored recording, or null. */
	async restore() {
		const db = await this.#database();
		const tx = db.transaction(['meta', 'chunks'], 'readonly');
		const info = await request(tx.objectStore('meta').get('latest'));
		if (!info || !info.chunks) return null;
		const recording = new Recording(info.meta);
		recording.events = info.events ?? [];
		recording.lost = info.lost ?? 0;
		for (let i = 0; i < info.chunks; i++) {
			const data = await request(tx.objectStore('chunks').get(i));
			if (!data) break;
			const chunk = new Chunk();
			chunk.current.set(data.current);
			chunk.logic.set(data.logic);
			chunk.length = data.current.length;
			chunk.fold(0, chunk.length);
			recording.chunks.push(chunk);
			recording.length += chunk.length;
			if (chunk.length < CHUNK_SIZE) break;
		}
		return recording.length ? recording : null;
	}

	#enqueue(job) {
		this.#queue = this.#queue.then(async () => {
			if (this.#failed) return;
			try {
				await job(await this.#database());
			} catch (error) {
				this.#failed = true;
				clearInterval(this.#timer);
				this.onError(error);
			}
		});
		return this.#queue;
	}

	async #database() {
		this.#db ??= await open();
		return this.#db;
	}
}
