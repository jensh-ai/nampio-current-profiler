// Small ZIP reader and writer on top of the browser's own deflate streams.
// Enough for recording files; no encryption and no ZIP64.
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const MAX_SIZE = 0xffffffff;

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

export function crc32(bytes, crc = 0) {
	let c = ~crc >>> 0;
	for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
	return ~c >>> 0;
}

/**
 * @param {{ name: string, parts: Iterable<Uint8Array> }[]} files `parts` is
 *   consumed lazily, so that large recordings are never copied as a whole
 * @returns {Promise<Blob>}
 */
export async function writeZip(files) {
	const encoder = new TextEncoder();
	const out = [];
	const directory = [];
	let offset = 0;
	for (const file of files) {
		const name = encoder.encode(file.name);
		let crc = 0;
		let size = 0;
		const iterator = file.parts[Symbol.iterator]();
		const source = new ReadableStream({
			pull(controller) {
				const { value, done } = iterator.next();
				if (done) return controller.close();
				crc = crc32(value, crc);
				size += value.length;
				controller.enqueue(value);
			},
		});
		const body = await new Response(source.pipeThrough(new CompressionStream('deflate-raw'))).blob();
		if (size > MAX_SIZE || offset + body.size > MAX_SIZE) throw new Error('The recording is too large for this file format (4 GB).');

		const header = new DataView(new ArrayBuffer(30));
		header.setUint32(0, LOCAL, true);
		writeCommon(header, 4, crc, body.size, size, name.length);
		out.push(header.buffer, name, body);

		const entry = new DataView(new ArrayBuffer(46));
		entry.setUint32(0, CENTRAL, true);
		entry.setUint16(4, 20, true);
		writeCommon(entry, 6, crc, body.size, size, name.length);
		entry.setUint32(42, offset, true);
		directory.push(entry.buffer, name);
		offset += 30 + name.length + body.size;
	}
	const directorySize = directory.reduce((n, part) => n + part.byteLength, 0);
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, END, true);
	end.setUint16(8, files.length, true);
	end.setUint16(10, files.length, true);
	end.setUint32(12, directorySize, true);
	end.setUint32(16, offset, true);
	return new Blob([...out, ...directory, end.buffer], { type: 'application/zip' });
}

function writeCommon(view, at, crc, packed, size, nameLength) {
	view.setUint16(at, 20, true); // version needed
	view.setUint16(at + 2, 0x0800, true); // UTF-8 names
	view.setUint16(at + 4, 8, true); // deflate
	view.setUint16(at + 6, 0, true); // time
	view.setUint16(at + 8, 0x21, true); // date: 1980-01-01, keeps files reproducible
	view.setUint32(at + 10, crc, true);
	view.setUint32(at + 14, packed, true);
	view.setUint32(at + 18, size, true);
	view.setUint16(at + 22, nameLength, true);
}

/**
 * List the entries of an archive.
 * @returns {Promise<Map<string, { size: number, stream: () => ReadableStream, bytes: () => Promise<Uint8Array> }>>}
 */
export async function readZip(blob) {
	const tailStart = Math.max(0, blob.size - 65557);
	const tail = new DataView(await blob.slice(tailStart).arrayBuffer());
	let at = tail.byteLength - 22;
	while (at >= 0 && tail.getUint32(at, true) !== END) at--;
	if (at < 0) throw new Error('This is not a valid recording file.');
	const count = tail.getUint16(at + 10, true);
	const directorySize = tail.getUint32(at + 12, true);
	const directoryStart = tail.getUint32(at + 16, true);
	if (directoryStart === MAX_SIZE) throw new Error('Files larger than 4 GB are not supported.');
	const directory = new DataView(await blob.slice(directoryStart, directoryStart + directorySize).arrayBuffer());

	const entries = new Map();
	const decoder = new TextDecoder();
	let p = 0;
	for (let k = 0; k < count; k++) {
		if (p + 46 > directory.byteLength || directory.getUint32(p, true) !== CENTRAL) throw new Error('The file is damaged.');
		const method = directory.getUint16(p + 10, true);
		const packed = directory.getUint32(p + 20, true);
		const size = directory.getUint32(p + 24, true);
		const nameLength = directory.getUint16(p + 28, true);
		const extra = directory.getUint16(p + 30, true);
		const comment = directory.getUint16(p + 32, true);
		const local = directory.getUint32(p + 42, true);
		const name = decoder.decode(new Uint8Array(directory.buffer, p + 46, nameLength));
		p += 46 + nameLength + extra + comment;
		if (method !== 0 && method !== 8) throw new Error(`Unsupported compression in ${name}.`);
		// The local header can have different lengths, so it must be looked at.
		const header = new DataView(await blob.slice(local, local + 30).arrayBuffer());
		const start = local + 30 + header.getUint16(26, true) + header.getUint16(28, true);
		const stream = () => {
			const raw = blob.slice(start, start + packed).stream();
			return method === 8 ? raw.pipeThrough(new DecompressionStream('deflate-raw')) : raw;
		};
		entries.set(name, {
			size,
			stream,
			bytes: async () => new Uint8Array(await new Response(stream()).arrayBuffer()),
		});
	}
	return entries;
}

/** Yield a byte stream in pieces whose length is a multiple of `unit`. */
export async function* aligned(stream, unit, pieceSize = 1 << 20) {
	const target = Math.ceil(pieceSize / unit) * unit;
	let buffer = new Uint8Array(target);
	let used = 0;
	const reader = stream.getReader();
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		let offset = 0;
		while (offset < value.length) {
			const n = Math.min(target - used, value.length - offset);
			buffer.set(value.subarray(offset, offset + n), used);
			used += n;
			offset += n;
			if (used === target) {
				yield buffer;
				buffer = new Uint8Array(target);
				used = 0;
			}
		}
	}
	const rest = Math.floor(used / unit) * unit;
	if (rest) yield buffer.slice(0, rest);
}
