// Finds trigger points: places where a signal crosses a level after it has
// been quiet for a while. The quiet time turns a burst of pulses, such as one
// wake-up with several radio packets, into a single trigger point.
//
// The scanner works incrementally, so it can follow a running recording, and
// it uses the block summaries to skip long quiet or busy stretches.
import { BLOCK_SIZES, CHUNK_SIZE } from '../core/recording.js';

export const MAX_TRIGGERS = 100000;
const HYSTERESIS = 0.1; // part of the level the signal must fall below it again

/**
 * Configuration: {
 *   source   'current', or a logic channel 'D0' ... 'D7'
 *   edge     'rising' | 'falling' | 'both'
 *   level    ampere, only for the current
 *   quiet    seconds the signal must have been on the other side before
 * }
 */
export class TriggerScanner {
	points = []; // sample indices, ascending
	falling = []; // for every point: true if it is a falling edge
	full = false; // more than MAX_TRIGGERS; the rest is not searched
	#edges;

	constructor(recording, config) {
		this.#edges = (config.edge === 'both' ? ['rising', 'falling'] : [config.edge])
			.map((edge) => ({ falling: edge === 'falling', scanner: new EdgeScanner(recording, { ...config, edge }), taken: 0 }));
	}

	/** Search the samples that were added since the last call. */
	scan() {
		if (this.full) return this.points;
		const found = [];
		for (const edge of this.#edges) {
			const { points } = edge.scanner;
			edge.scanner.scan();
			for (; edge.taken < points.length; edge.taken++) found.push([points[edge.taken], edge.falling]);
		}
		// All edges have been searched up to the same sample, so what is new now
		// comes after everything found before.
		if (this.#edges.length > 1) found.sort((a, b) => a[0] - b[0]);
		for (const [index, falling] of found) {
			if (this.points.length >= MAX_TRIGGERS) break;
			this.points.push(index);
			this.falling.push(falling);
		}
		this.full = this.points.length >= MAX_TRIGGERS;
		return this.points;
	}
}

class EdgeScanner {
	points = [];
	#recording;
	#position = 0;
	#quietSince = -1; // start of the current quiet phase, -1 while active
	#quiet;
	#idle; // (value, logic) => boolean
	#active;
	#blockIdle; // (level, block) => block contains idle samples
	#blockActive;

	constructor(recording, { source, edge, level, quiet }) {
		this.#recording = recording;
		this.#quiet = Math.max(1, Math.round(quiet * recording.sampleRate));
		const rising = edge !== 'falling';
		if (source === 'current') {
			const back = level - (rising ? 1 : -1) * HYSTERESIS * Math.abs(level);
			if (rising) {
				this.#active = (v) => v >= level;
				this.#idle = (v) => v < back;
				this.#blockActive = (l, b) => l.max[b] >= level;
				this.#blockIdle = (l, b) => l.min[b] < back;
			} else {
				this.#active = (v) => v <= level;
				this.#idle = (v) => v > back;
				this.#blockActive = (l, b) => l.min[b] <= level;
				this.#blockIdle = (l, b) => l.max[b] > back;
			}
		} else {
			const mask = 1 << Number(source.slice(1));
			const wanted = rising ? mask : 0;
			this.#active = (_, logic) => (logic & mask) === wanted;
			this.#idle = (_, logic) => (logic & mask) !== wanted;
			this.#blockActive = (l, b) => ((rising ? l.high[b] : l.low[b]) & mask) !== 0;
			this.#blockIdle = (l, b) => ((rising ? l.low[b] : l.high[b]) & mask) !== 0;
		}
	}

	scan() {
		const end = this.#recording.length;
		let i = this.#position;
		while (i < end && this.points.length < MAX_TRIGGERS) {
			const chunk = this.#recording.chunks[Math.floor(i / CHUNK_SIZE)];
			const local = i % CHUNK_SIZE;
			const skipped = this.#skip(chunk, local, end - i);
			if (skipped) {
				i += skipped;
				continue;
			}
			// Look at single samples up to the next block border.
			const stop = Math.min(local + BLOCK_SIZES[0] - (local % BLOCK_SIZES[0]), local + end - i);
			for (let k = local; k < stop; k++, i++) {
				const v = chunk.current[k];
				if (v !== v) continue; // a lost sample changes nothing
				const logic = chunk.logic[k];
				if (this.#quietSince < 0) {
					if (this.#idle(v, logic)) this.#quietSince = i;
				} else if (this.#active(v, logic)) {
					if (i - this.#quietSince >= this.#quiet) this.points.push(i);
					this.#quietSince = -1;
				}
			}
		}
		this.#position = i;
	}

	// Length of the largest block that starts here and cannot change the state.
	#skip(chunk, local, available) {
		for (let l = BLOCK_SIZES.length - 1; l >= 0; l--) {
			const size = BLOCK_SIZES[l];
			if (local % size !== 0 || size > available) continue;
			const level = chunk.levels[l];
			const block = local / size;
			if (level.count[block] === 0) return size;
			if (!(this.#quietSince < 0 ? this.#blockIdle : this.#blockActive)(level, block)) return size;
		}
		return 0;
	}
}

/** Position of the first entry above `value` in an ascending list. */
export function upperBound(list, value) {
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (list[mid] <= value) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}
