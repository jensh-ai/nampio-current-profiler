// In-memory recording: current samples plus eight logic channels at a constant
// sample rate. Lost samples are stored as NaN so that time stays correct.
//
// Samples live in fixed-size chunks. Every chunk carries two summary levels
// (blocks of 64 and 4096 samples) and the whole chunk is the third, so range
// statistics and drawing stay fast for a hundred million samples.
import { Emitter } from './emitter.js';

export const CHUNK_SIZE = 1 << 18;
export const BLOCK_SIZES = [64, 4096, CHUNK_SIZE];

class Level {
	constructor(blockSize) {
		const n = CHUNK_SIZE / blockSize;
		this.blockSize = blockSize;
		this.min = new Float32Array(n).fill(Infinity);
		this.max = new Float32Array(n).fill(-Infinity);
		this.sum = new Float64Array(n);
		this.count = new Uint32Array(n);
		this.high = new Uint8Array(n); // logic channels high at least once
		this.low = new Uint8Array(n); // logic channels low at least once
	}
}

export class Chunk {
	constructor() {
		this.length = 0;
		this.current = new Float32Array(CHUNK_SIZE);
		this.logic = new Uint8Array(CHUNK_SIZE);
		this.levels = BLOCK_SIZES.map((size) => new Level(size));
	}

	/** Recompute the summaries that cover the samples [from, to). */
	fold(from, to) {
		if (to <= from) return;
		const [fine, ...coarse] = this.levels;
		const size = fine.blockSize;
		for (let b = Math.floor(from / size); b * size < to; b++) {
			let min = Infinity, max = -Infinity, sum = 0, count = 0, high = 0, low = 0;
			const end = Math.min((b + 1) * size, this.length);
			for (let i = b * size; i < end; i++) {
				const v = this.current[i];
				if (v !== v) continue; // NaN: lost sample
				if (v < min) min = v;
				if (v > max) max = v;
				sum += v;
				count++;
				high |= this.logic[i];
				low |= ~this.logic[i];
			}
			fine.min[b] = min; fine.max[b] = max; fine.sum[b] = sum;
			fine.count[b] = count; fine.high[b] = high; fine.low[b] = low;
		}
		let below = fine;
		for (const level of coarse) {
			const ratio = level.blockSize / below.blockSize;
			for (let b = Math.floor(from / level.blockSize); b * level.blockSize < to; b++) {
				const acc = emptyStats();
				for (let k = b * ratio; k < (b + 1) * ratio; k++) addBlock(acc, below, k);
				level.min[b] = acc.min; level.max[b] = acc.max; level.sum[b] = acc.sum;
				level.count[b] = acc.count; level.high[b] = acc.high; level.low[b] = acc.low;
			}
			below = level;
		}
	}
}

function emptyStats() {
	return { min: Infinity, max: -Infinity, sum: 0, count: 0, high: 0, low: 0 };
}

function addBlock(acc, level, b) {
	if (level.count[b] === 0) return;
	if (level.min[b] < acc.min) acc.min = level.min[b];
	if (level.max[b] > acc.max) acc.max = level.max[b];
	acc.sum += level.sum[b];
	acc.count += level.count[b];
	acc.high |= level.high[b];
	acc.low |= level.low[b];
}

/**
 * Metadata: { sampleRate, startTime (ms epoch), voltage (V), mode, device, notes }
 * `voltage` is the one at the start.
 * Events: [{ index, type, label, volt? }], e.g. markers and changes of the
 * supply; `volt` is the voltage from there on, 0 if the output is off.
 */
export class Recording extends Emitter {
	constructor(meta = {}) {
		super();
		this.meta = { sampleRate: 100000, startTime: Date.now(), voltage: null, mode: null, device: null, ...meta };
		this.chunks = [];
		this.events = [];
		this.length = 0;
		this.lost = 0;
	}

	get sampleRate() { return this.meta.sampleRate; }
	get duration() { return this.length / this.meta.sampleRate; }

	/** Append samples (ampere, logic byte). Arrays must have equal length. */
	append(current, logic) {
		let offset = 0;
		while (offset < current.length) {
			let chunk = this.chunks.at(-1);
			if (!chunk || chunk.length === CHUNK_SIZE) {
				chunk = new Chunk();
				this.chunks.push(chunk);
			}
			const n = Math.min(CHUNK_SIZE - chunk.length, current.length - offset);
			const from = chunk.length;
			chunk.current.set(current.subarray(offset, offset + n), from);
			chunk.logic.set(logic.subarray(offset, offset + n), from);
			chunk.length += n;
			chunk.fold(from, from + n);
			this.length += n;
			offset += n;
		}
		this.emit('append', current.length);
	}

	addEvent(type, label, index = this.length) {
		const event = { index, type, label };
		this.events.push(event);
		this.emit('event', event);
		return event;
	}

	/** Parts of [from, to) with a constant voltage; `volt` is null if unknown. */
	voltages(from, to) {
		from = Math.max(0, Math.round(from));
		to = Math.min(this.length, Math.round(to));
		// Recordings of the first versions have the voltage only in the label, and
		// `meta` was overwritten with the last one, so that the first is lost.
		let volt = this.meta.voltage || null;
		const changes = [];
		for (const event of this.events) {
			const old = event.type === 'voltage' || event.type === 'append' ? parseFloat(/([\d.]+) V$/.exec(event.label)?.[1]) : NaN;
			if (Number.isFinite(event.volt)) changes.push({ index: event.index, volt: event.volt });
			else if (old) { changes.push({ index: event.index, volt: old }); volt = null; }
		}
		changes.sort((a, b) => a.index - b.index);
		const parts = [];
		let start = from;
		for (const change of changes) {
			const index = Math.min(to, change.index);
			if (index > start) {
				if (parts.at(-1)?.volt === volt) parts.at(-1).to = index;
				else parts.push({ from: start, to: index, volt });
				start = index;
			}
			volt = change.volt;
		}
		if (to > start) {
			if (parts.length && parts.at(-1).volt === volt) parts.at(-1).to = to;
			else parts.push({ from: start, to, volt });
		}
		return parts;
	}

	/** Voltage at the end of the recording, or null. */
	get lastVoltage() {
		return this.events.filter((e) => Number.isFinite(e.volt)).sort((a, b) => a.index - b.index).at(-1)?.volt ?? this.meta.voltage ?? null;
	}

	/**
	 * Energy in joule, with the voltage that was set at each time. `value` is null
	 * if a part of the voltage is unknown; the result is null if all of it is.
	 * `min` and `max` are the voltages while the output was on, 0 if it never was.
	 * `charge(from, to)` replaces the charge of a part, e.g. to subtract a base load.
	 */
	energy(from, to, charge = (a, b) => this.stats(a, b)?.charge) {
		const parts = this.voltages(from, to);
		const known = parts.filter((p) => p.volt !== null).map((p) => p.volt);
		if (!known.length) return null;
		let value = 0;
		for (const part of parts) {
			const coulomb = charge(part.from, part.to);
			if (Number.isFinite(coulomb)) value += coulomb * part.volt; // else: all samples are lost
		}
		const on = known.filter((volt) => volt > 0);
		return { value: known.length === parts.length ? value : null, min: on.length ? Math.min(...on) : 0, max: Math.max(...known) };
	}

	at(index) {
		if (index < 0 || index >= this.length) return NaN;
		return this.chunks[Math.floor(index / CHUNK_SIZE)].current[index % CHUNK_SIZE];
	}

	logicAt(index) {
		if (index < 0 || index >= this.length) return 0;
		return this.chunks[Math.floor(index / CHUNK_SIZE)].logic[index % CHUNK_SIZE];
	}

	/** Exact statistics of the samples [from, to); null if there are none. */
	stats(from, to) {
		from = Math.max(0, Math.round(from));
		to = Math.min(this.length, Math.round(to));
		if (!(to > from)) return null;
		const acc = emptyStats();
		let i = from;
		while (i < to) {
			const chunk = this.chunks[Math.floor(i / CHUNK_SIZE)];
			const local = i % CHUNK_SIZE;
			let used = false;
			for (let l = BLOCK_SIZES.length - 1; l >= 0; l--) {
				const size = BLOCK_SIZES[l];
				if (local % size === 0 && i + size <= to) {
					addBlock(acc, chunk.levels[l], local / size);
					i += size;
					used = true;
					break;
				}
			}
			if (used) continue;
			const v = chunk.current[local];
			if (v === v) {
				if (v < acc.min) acc.min = v;
				if (v > acc.max) acc.max = v;
				acc.sum += v;
				acc.count++;
				acc.high |= chunk.logic[local];
				acc.low |= ~chunk.logic[local];
			}
			i++;
		}
		const total = to - from;
		const mean = acc.count ? acc.sum / acc.count : NaN;
		const seconds = total / this.sampleRate;
		return {
			from, to, seconds,
			min: acc.count ? acc.min : NaN,
			max: acc.count ? acc.max : NaN,
			mean,
			// Lost samples are bridged with the mean of the valid ones.
			charge: mean * seconds,
			count: acc.count,
			lost: total - acc.count,
			high: acc.high,
			low: acc.low & 0xff,
		};
	}

	/**
	 * Reduce [from, to) to bins of `size` samples aligned to multiples of
	 * `size`, for drawing and analysis. With `exact` the bin limits are exact;
	 * otherwise they are rounded to blocks well below the bin size.
	 */
	bins(from, to, size, exact = false) {
		size = Math.max(1, size);
		const first = Math.max(0, Math.floor(from / size));
		const last = Math.min(Math.ceil(to / size), Math.ceil(this.length / size));
		const n = Math.max(0, last - first);
		const out = {
			first, size, length: n,
			min: new Float32Array(n), max: new Float32Array(n), mean: new Float32Array(n),
			high: new Uint8Array(n), low: new Uint8Array(n),
		};
		const block = exact ? 1 : size >= BLOCK_SIZES[1] * 8 ? BLOCK_SIZES[1] : size >= BLOCK_SIZES[0] * 8 ? BLOCK_SIZES[0] : 1;
		for (let b = 0; b < n; b++) {
			const lo = Math.round(((first + b) * size) / block) * block;
			const hi = Math.min(this.length, Math.max(lo + 1, Math.round(((first + b + 1) * size) / block) * block));
			const s = this.#binStats(lo, hi);
			out.min[b] = s.count ? s.min : NaN;
			out.max[b] = s.count ? s.max : NaN;
			out.mean[b] = s.count ? s.sum / s.count : NaN;
			out.high[b] = s.high;
			out.low[b] = s.low;
		}
		return out;
	}

	#binStats(lo, hi) {
		const acc = emptyStats();
		let i = lo;
		while (i < hi) {
			const chunk = this.chunks[Math.floor(i / CHUNK_SIZE)];
			if (!chunk) break;
			const local = i % CHUNK_SIZE;
			if (local % 4096 === 0 && i + 4096 <= hi) {
				addBlock(acc, chunk.levels[1], local >> 12);
				i += 4096;
			} else if (local % 64 === 0 && (i + 64 <= hi || hi === this.length)) {
				addBlock(acc, chunk.levels[0], local >> 6);
				i += 64;
			} else {
				const v = chunk.current[local];
				if (v === v) {
					if (v < acc.min) acc.min = v;
					if (v > acc.max) acc.max = v;
					acc.sum += v;
					acc.count++;
					acc.high |= chunk.logic[local];
					acc.low |= ~chunk.logic[local];
				}
				i++;
			}
		}
		return acc;
	}

	/** Copy samples out, e.g. for export. */
	slice(from, to) {
		from = Math.max(0, from);
		to = Math.min(this.length, to);
		const n = Math.max(0, to - from);
		const current = new Float32Array(n);
		const logic = new Uint8Array(n);
		let done = 0;
		while (done < n) {
			const i = from + done;
			const chunk = this.chunks[Math.floor(i / CHUNK_SIZE)];
			const local = i % CHUNK_SIZE;
			const part = Math.min(n - done, CHUNK_SIZE - local);
			current.set(chunk.current.subarray(local, local + part), done);
			logic.set(chunk.logic.subarray(local, local + part), done);
			done += part;
		}
		return { current, logic };
	}
}

/** Averages a full-rate stream down by an integer factor. */
export class Decimator {
	constructor(factor) {
		this.factor = factor;
		this.reset();
	}

	reset() {
		this.sum = 0; this.valid = 0; this.seen = 0; this.logic = 0;
	}

	push(current, logic) {
		if (this.factor === 1) return { current, logic };
		const outCurrent = new Float32Array(Math.floor((this.seen + current.length) / this.factor));
		const outLogic = new Uint8Array(outCurrent.length);
		let n = 0;
		for (let i = 0; i < current.length; i++) {
			const v = current[i];
			if (v === v) { this.sum += v; this.valid++; }
			this.logic |= logic[i]; // a short high pulse must not disappear
			if (++this.seen === this.factor) {
				outCurrent[n] = this.valid ? this.sum / this.valid : NaN;
				outLogic[n++] = this.logic;
				this.reset();
			}
		}
		return { current: outCurrent, logic: outLogic };
	}
}
