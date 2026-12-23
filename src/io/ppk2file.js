// Session files of Nordic's Power Profiler app (*.ppk2), a ZIP archive with
//   metadata.json   { metadata: { samplesPerSecond, startSystemTime }, formatVersion }
//   session.raw     6 bytes per sample: float32 µA, uint16 with two bits per
//                   logic channel (01 = low, 10 = high, 11 = both)
//   minimap.raw     JSON with a min/max overview, required by Nordic's app
// Documented in docs/protocols/file-formats.md.
import { Recording } from '../core/recording.js';
import { aligned, readZip, writeZip } from './zip.js';

const FRAME = 6;
const MINIMAP_POINTS = 10000;
const MINIMAP_FLOOR_NA = 200;

/** Spread eight channel bits to bit pairs. */
export function toBitPairs(logic) {
	let pairs = 0;
	for (let n = 0; n < 8; n++) pairs |= ((logic >> n) & 1 ? 2 : 1) << (2 * n);
	return pairs;
}

export function fromBitPairs(pairs) {
	let logic = 0;
	for (let n = 0; n < 8; n++) logic |= ((pairs >> (2 * n + 1)) & 1) << n;
	return logic;
}

export async function importPpk2(blob) {
	const entries = await readZip(blob);
	const session = entries.get('session.raw');
	const info = entries.get('metadata.json');
	if (!session || !info) throw new Error('This is not a .ppk2 recording.');
	const { metadata } = JSON.parse(new TextDecoder().decode(await info.bytes()));
	if (!(metadata?.samplesPerSecond > 0)) throw new Error('The file has no sample rate.');
	const recording = new Recording({
		sampleRate: metadata.samplesPerSecond,
		startTime: metadata.startSystemTime ?? null,
		device: { name: 'PPK2', source: 'Imported .ppk2 file' },
	});
	for await (const piece of aligned(session.stream(), FRAME)) {
		const view = new DataView(piece.buffer, 0, piece.length);
		const n = piece.length / FRAME;
		const current = new Float32Array(n);
		const logic = new Uint8Array(n);
		for (let k = 0; k < n; k++) {
			current[k] = view.getFloat32(k * FRAME, true) * 1e-6;
			logic[k] = fromBitPairs(view.getUint16(k * FRAME + 4, true));
		}
		recording.append(current, logic);
	}
	return recording;
}

export async function exportPpk2(recording) {
	const pairs = Uint16Array.from({ length: 256 }, (_, logic) => toBitPairs(logic));
	function* session() {
		for (const chunk of recording.chunks) {
			const bytes = new Uint8Array(chunk.length * FRAME);
			const view = new DataView(bytes.buffer);
			for (let k = 0; k < chunk.length; k++) {
				view.setFloat32(k * FRAME, chunk.current[k] * 1e6, true);
				view.setUint16(k * FRAME + 4, pairs[chunk.logic[k]], true);
			}
			yield bytes;
		}
	}
	const encode = (value) => [new TextEncoder().encode(JSON.stringify(value))];
	return writeZip([
		{ name: 'session.raw', parts: session() },
		{
			name: 'metadata.json',
			parts: encode({
				metadata: { samplesPerSecond: recording.sampleRate, startSystemTime: recording.meta.startTime ?? undefined },
				formatVersion: 2,
			}),
		},
		{ name: 'minimap.raw', parts: encode(minimap(recording)) },
	]);
}

function minimap(recording) {
	// The app folds pairs of points, so the number of samples per point is a
	// power of two and the point count stays below its limit.
	let fold = 1;
	while (recording.length / fold >= MINIMAP_POINTS) fold *= 2;
	const bins = recording.bins(0, recording.length, fold, true);
	const microseconds = 1e6 / recording.sampleRate;
	const min = [];
	const max = [];
	for (let k = 0; k < bins.length; k++) {
		const x = (k + 0.5) * fold * microseconds;
		const valid = bins.min[k] === bins.min[k];
		min.push({ x, y: valid ? Math.max(MINIMAP_FLOOR_NA, bins.min[k] * 1e9) : Number.MAX_VALUE });
		max.push({ x, y: valid ? Math.max(MINIMAP_FLOOR_NA, bins.max[k] * 1e9) : -Number.MAX_VALUE });
	}
	return {
		lastElementFoldCount: recording.length % fold,
		data: { length: bins.length, min, max },
		maxNumberOfElements: MINIMAP_POINTS,
		numberOfTimesToFold: fold,
	};
}
