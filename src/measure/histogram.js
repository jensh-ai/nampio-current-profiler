// Distribution of the current values in a range. Every sample stands for the
// same time, so the share of the samples is also the share of the time.
import { CHUNK_SIZE } from '../core/recording.js';

const CELLS = 3600; // fine cells; bars and percentiles are derived from them
const BLOCK = 64; // samples of the finest summary level in a recording
const FLOAT_SHIFT = 10; // keeps 13 bits of the mantissa, 0.012 % resolution
export const HISTOGRAM_FLOOR = 1e-7; // ampere, as on the logarithmic axis of the chart
export const BAR_COUNTS = [50, 100, 200]; // divisors of CELLS

/**
 * @param {'auto'|'linear'|'log'} scale
 * @returns null without valid samples, otherwise `cells` (counts between `lo`
 *   and `hi`), `floor` (samples at or below the floor, only if logarithmic),
 *   `total` (valid samples) and the `scale` in use.
 */
export function analyzeHistogram(recording, from, to, scale = 'auto') {
	from = Math.max(0, Math.round(from));
	to = Math.min(recording.length, Math.round(to));
	const stats = recording.stats(from, to);
	if (!stats?.count) return null;
	const { min, max } = stats;
	if (scale === 'auto') scale = max >= 20 * Math.max(min, HISTOGRAM_FLOOR) ? 'log' : 'linear';
	if (max <= HISTOGRAM_FLOOR) scale = 'linear'; // nothing to see above the floor
	const log = scale === 'log';
	let lo = log ? Math.max(min, HISTOGRAM_FLOOR) : min;
	let hi = max;
	if (!(hi - lo > Math.abs(hi) * 1e-6)) { // a constant value still needs a width
		const margin = Math.max(Math.abs(hi) * 1e-3, 1e-10);
		lo -= margin;
		hi += margin;
	}
	const cells = new Float64Array(CELLS);
	const floor = log ? countLog(recording, from, to, lo, hi, cells) : countLinear(recording, from, to, lo, hi, cells);
	return { scale, lo, hi, cells, floor, total: stats.count, min, max };
}

// Calls block(chunk, index) for whole blocks and samples(chunk, from, to) for
// what is left at both ends.
function walk(recording, from, to, block, samples) {
	for (let i = from; i < to;) {
		const chunk = recording.chunks[Math.floor(i / CHUNK_SIZE)];
		const start = i % CHUNK_SIZE;
		const end = Math.min(CHUNK_SIZE, start + to - i);
		const first = Math.min(end, Math.ceil(start / BLOCK) * BLOCK);
		const last = Math.max(first, Math.floor(end / BLOCK) * BLOCK);
		samples(chunk, start, first);
		for (let b = first / BLOCK; b < last / BLOCK; b++) if (!block(chunk, b)) samples(chunk, b * BLOCK, (b + 1) * BLOCK);
		samples(chunk, last, end);
		i += end - start;
	}
}

function countLinear(recording, from, to, lo, hi, cells) {
	const k = CELLS / (hi - lo);
	const cell = (v) => Math.min(CELLS - 1, Math.max(0, Math.floor((v - lo) * k)));
	walk(recording, from, to, (chunk, b) => {
		const { min, max, count } = chunk.levels[0];
		if (!count[b]) return true;
		const c = cell(min[b]);
		if (c !== cell(max[b])) return false;
		cells[c] += count[b];
		return true;
	}, (chunk, start, end) => {
		const current = chunk.current;
		for (let i = start; i < end; i++) {
			const v = current[i];
			if (v === v) cells[Math.min(CELLS - 1, ((v - lo) * k) | 0)]++;
		}
	});
	return 0;
}

// The upper bits of a positive float grow with its value. A table from these
// bits to the cells replaces one logarithm per sample.
function countLog(recording, from, to, lo, hi, cells) {
	const float = new Float32Array(1);
	const bits = new Int32Array(float.buffer);
	const key = (v) => { float[0] = v; return bits[0] >> FLOAT_SHIFT; };
	const base = key(lo);
	const table = new Uint16Array(key(hi) - base + 1);
	const k = CELLS / Math.log(hi / lo);
	for (let i = 0; i < table.length; i++) {
		bits[0] = ((base + i) << FLOAT_SHIFT) | (1 << (FLOAT_SHIFT - 1)); // middle of the step
		table[i] = Math.min(CELLS - 1, Math.max(0, Math.floor(Math.log(float[0] / lo) * k)));
	}
	let floor = 0;
	walk(recording, from, to, (chunk, b) => {
		const { min, max, count } = chunk.levels[0];
		if (!count[b]) return true;
		if (max[b] <= HISTOGRAM_FLOOR) { floor += count[b]; return true; }
		if (min[b] <= HISTOGRAM_FLOOR) return false;
		const c = table[key(min[b]) - base];
		if (c !== table[key(max[b]) - base]) return false;
		cells[c] += count[b];
		return true;
	}, (chunk, start, end) => {
		const current = chunk.current;
		const raw = (chunk.currentBits ??= new Int32Array(current.buffer));
		for (let i = start; i < end; i++) {
			const v = current[i];
			if (v > HISTOGRAM_FLOOR) cells[table[(raw[i] >> FLOAT_SHIFT) - base]]++;
			else if (v === v) floor++;
		}
	});
	return floor;
}

/** Current at a position from 0 (lo) to 1 (hi) along the axis, and back. */
export function valueAt(h, position) {
	return h.scale === 'log' ? h.lo * (h.hi / h.lo) ** position : h.lo + (h.hi - h.lo) * position;
}

export function positionOf(h, value) {
	return h.scale === 'log' ? Math.log(value / h.lo) / Math.log(h.hi / h.lo) : (value - h.lo) / (h.hi - h.lo);
}

/** Combine the cells to `n` bars of equal width on the axis. */
export function bars(h, n) {
	const size = CELLS / n;
	return Float64Array.from({ length: n }, (_, b) => {
		let sum = 0;
		for (let c = b * size; c < (b + 1) * size; c++) sum += h.cells[c];
		return sum;
	});
}

/** Current that is not exceeded for the fraction q of the time; -Infinity: at or below the floor. */
export function percentile(h, q) {
	let left = q * h.total - h.floor;
	if (left < 0 || (left === 0 && h.floor)) return -Infinity;
	for (let c = 0; c < CELLS; c++) {
		if (h.cells[c] && h.cells[c] >= left) {
			return Math.min(h.max, Math.max(h.min, valueAt(h, (c + left / h.cells[c]) / CELLS)));
		}
		left -= h.cells[c];
	}
	return h.max;
}

/** Fraction of the time with a current below `value`, the inverse of percentile(). */
export function shareBelow(h, value) {
	const position = value > 0 || h.scale === 'linear' ? positionOf(h, value) * CELLS : -1;
	let count = position < 0 && h.scale === 'linear' ? 0 : h.floor;
	for (let c = 0; c < CELLS && c < position; c++) count += h.cells[c] * Math.min(1, position - c);
	return count / h.total;
}
