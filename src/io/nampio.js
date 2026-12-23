// Native recording file (*.nampio): a ZIP archive with
//   recording.json   format version, metadata and events
//   current.f32      little-endian 32-bit floats in ampere, NaN = lost sample
//   logic.u8         one byte per sample, bit n = logic channel n
// Documented in docs/protocols/file-formats.md.
import { Recording } from '../core/recording.js';
import { aligned, readZip, writeZip } from './zip.js';

export const FORMAT = 'nampio-recording';
export const FORMAT_VERSION = 1;

export async function exportNampio(recording) {
	const header = {
		format: FORMAT,
		formatVersion: FORMAT_VERSION,
		samples: recording.length,
		lost: recording.lost,
		meta: recording.meta,
		events: recording.events,
	};
	function* parts(field) {
		for (const chunk of recording.chunks) {
			const data = chunk[field].subarray(0, chunk.length);
			yield new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		}
	}
	return writeZip([
		{ name: 'recording.json', parts: [new TextEncoder().encode(JSON.stringify(header, null, '\t'))] },
		{ name: 'current.f32', parts: parts('current') },
		{ name: 'logic.u8', parts: parts('logic') },
	]);
}

export async function importNampio(blob) {
	const entries = await readZip(blob);
	const header = JSON.parse(new TextDecoder().decode(await entries.get('recording.json').bytes()));
	if (header.format !== FORMAT) throw new Error('This is not a Nampio recording.');
	if (header.formatVersion > FORMAT_VERSION) throw new Error('This recording was written by a newer version of Nampio.');
	if (!(header.meta?.sampleRate > 0)) throw new Error('The recording has no sample rate.');
	const current = entries.get('current.f32');
	const logic = entries.get('logic.u8');
	if (!current || !logic) throw new Error('The recording is incomplete.');

	const recording = new Recording(header.meta);
	const PIECE = 1 << 18;
	const logicPieces = aligned(logic.stream(), 1, PIECE);
	for await (const piece of aligned(current.stream(), 4, PIECE * 4)) {
		const samples = new Float32Array(piece.buffer, 0, piece.length / 4);
		const { value } = await logicPieces.next();
		if (!value || value.length !== samples.length) throw new Error('The recording is damaged.');
		recording.append(samples, value);
	}
	recording.events = Array.isArray(header.events) ? header.events : [];
	recording.lost = header.lost ?? 0;
	return recording;
}
