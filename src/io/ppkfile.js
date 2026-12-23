// Recordings of older versions of Nordic's Power Profiler app (*.ppk, before
// version 4). One raw deflate stream without any header:
//   BSON document   options.{samplesPerSecond, samplingTime, index, timestamp}
//   uint32, bytes   length in bytes, then float32 µA for each sample
//   uint32, bytes   length in bytes, then uint16 with two bits per logic channel
// The app saved its whole ring buffer of fixed size, so that most of the file
// can be empty. `index` is where the next sample would have been written.
// Documented in docs/protocols/file-formats.md.
import { Recording } from '../core/recording.js';
import { fromBitPairs } from './ppk2file.js';

const PIECE = 1 << 18; // samples
const HEADER_MAX = 1 << 20;

export async function importPpk(blob) {
	const reader = new ByteReader(blob.stream().pipeThrough(new DecompressionStream('deflate-raw')));
	try {
		return await read(reader);
	} finally {
		reader.cancel(); // the rest may be hundreds of megabytes of nothing
	}
}

async function read(reader) {
	let options;
	try {
		const size = await reader.uint32();
		if (!(size > 4 && size < HEADER_MAX)) throw new Error('No header');
		const header = new Uint8Array(size);
		header.set(await reader.bytes(size - 4), 4);
		options = parseBson(new DataView(header.buffer)).options;
	} catch {
		// PuTTY keys have the same extension.
		throw new Error('This is not a recording of the Power Profiler app.');
	}
	const sampleRate = options?.samplesPerSecond || 1e6 / options?.samplingTime;
	if (!(sampleRate > 0)) throw new Error('The file has no sample rate.');
	const size = (await reader.uint32()) / 4;
	const index = options.index;
	if (!Number.isInteger(size) || !(index >= 0 && index <= size)) throw new Error('The recording is damaged.');

	// Once the ring buffer is full, the oldest sample is at `index`.
	const wrapped = (options.timestamp ?? 0) * 1e-6 * sampleRate > size - 0.5;
	const used = wrapped ? size : index;
	const current = [];
	for (let i = 0; i < used; i += PIECE) {
		const bytes = await reader.bytes(Math.min(PIECE, used - i) * 4);
		const view = new DataView(bytes.buffer);
		const piece = new Float32Array(bytes.length / 4);
		for (let k = 0; k < piece.length; k++) piece[k] = view.getFloat32(k * 4, true) * 1e-6;
		current.push(piece);
	}
	await reader.skip((size - used) * 4);

	// The first PPK had no logic channels.
	const hasLogic = (await reader.uint32().catch(() => 0)) >= used * 2;
	const logic = [];
	for (const piece of current) {
		const levels = new Uint8Array(piece.length);
		if (hasLogic) {
			const view = new DataView((await reader.bytes(piece.length * 2)).buffer);
			for (let k = 0; k < piece.length; k++) levels[k] = fromBitPairs(view.getUint16(k * 2, true));
		}
		logic.push(levels);
	}

	const recording = new Recording({ sampleRate, startTime: null, device: { name: 'PPK', source: 'Imported .ppk file' } });
	const append = (from, to) => {
		for (let i = from; i < to;) {
			const n = Math.floor(i / PIECE);
			const start = i - n * PIECE;
			const end = Math.min(current[n].length, start + to - i);
			recording.append(current[n].subarray(start, end), logic[n].subarray(start, end));
			i += end - start;
		}
	};
	if (wrapped) append(index, size);
	append(0, index);
	return recording;
}

/** Takes pieces of a wanted length from a stream. */
class ByteReader {
	#reader;
	#chunk = new Uint8Array(0);

	constructor(stream) { this.#reader = stream.getReader(); }

	async #take(n, use) {
		while (n > 0) {
			if (!this.#chunk.length) {
				const { value, done } = await this.#reader.read();
				if (done) throw new Error('The file is incomplete.');
				this.#chunk = value;
			}
			const part = this.#chunk.subarray(0, n);
			use?.(part);
			this.#chunk = this.#chunk.subarray(part.length);
			n -= part.length;
		}
	}

	async bytes(n) {
		const out = new Uint8Array(n);
		let done = 0;
		await this.#take(n, (part) => { out.set(part, done); done += part.length; });
		return out;
	}

	async uint32() { return new DataView((await this.bytes(4)).buffer).getUint32(0, true); }
	skip(n) { return this.#take(n); }
	cancel() { this.#reader.cancel().catch(() => {}); }
}

/** The part of BSON that occurs in these files: numbers, texts, documents. */
export function parseBson(view, offset = 0) {
	const text = new TextDecoder();
	const slice = (from, to) => text.decode(new Uint8Array(view.buffer, view.byteOffset + from, to - from));
	const document = (at) => {
		const end = at + view.getInt32(at, true);
		const result = {};
		at += 4;
		for (;;) {
			const type = view.getUint8(at++);
			if (type === 0) return { value: result, end };
			const start = at;
			while (view.getUint8(at)) at++;
			const name = slice(start, at++);
			let value;
			if (type === 0x01) { value = view.getFloat64(at, true); at += 8; }
			else if (type === 0x02) { const n = view.getInt32(at, true); value = slice(at + 4, at + 3 + n); at += 4 + n; }
			else if (type === 0x03 || type === 0x04) ({ value, end: at } = document(at));
			else if (type === 0x08) value = view.getUint8(at++) === 1;
			else if (type === 0x09 || type === 0x12) { value = Number(view.getBigInt64(at, true)); at += 8; }
			else if (type === 0x10) { value = view.getInt32(at, true); at += 4; }
			else if (type === 0x06 || type === 0x0a) value = null;
			else throw new Error(`Unknown BSON type ${type}`);
			Object.defineProperty(result, name, { value, enumerable: true });
		}
	};
	return document(offset).value;
}
