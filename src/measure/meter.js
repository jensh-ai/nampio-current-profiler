// Statistics of the live signal for the DC meter: a steady reading, and how
// much the signal varies. Works on the full sample rate without keeping the
// samples; ten milliseconds each are reduced to count, mean and squared
// deviation, and such blocks can be combined exactly.
const BLOCK_SECONDS = 0.01;

export class MeterStats {
	#blockSize;
	#blocks = []; // ring buffer
	#next = 0;
	#filled = 0;
	#open;

	/** @param {number} seconds length of the window for the variance */
	constructor(sampleRate, seconds = 2) {
		this.#blockSize = Math.max(1, Math.round(sampleRate * BLOCK_SECONDS));
		this.#blocks = new Array(Math.max(1, Math.round(seconds / BLOCK_SECONDS)));
		this.#open = emptyBlock();
	}

	/** Add samples in ampere; lost samples (NaN) are left out. */
	push(current) {
		let b = this.#open;
		for (let i = 0; i < current.length; i++) {
			const v = current[i];
			b.seen++;
			if (v === v) {
				b.count++;
				const d = v - b.mean;
				b.mean += d / b.count;
				b.squares += d * (v - b.mean);
				if (v < b.min) b.min = v;
				if (v > b.max) b.max = v;
			}
			if (b.seen >= this.#blockSize) {
				this.#blocks[this.#next] = b;
				this.#next = (this.#next + 1) % this.#blocks.length;
				this.#filled = Math.min(this.#filled + 1, this.#blocks.length);
				b = this.#open = emptyBlock();
			}
		}
	}

	/** Combine the latest `seconds`, at most the length of the window. */
	read(seconds) {
		const n = Math.min(this.#filled, Math.max(1, Math.round(seconds / BLOCK_SECONDS)));
		const all = emptyBlock();
		for (let k = 1; k <= n; k++) {
			const b = this.#blocks[(this.#next - k + this.#blocks.length) % this.#blocks.length];
			if (!b.count) continue;
			const count = all.count + b.count;
			const d = b.mean - all.mean;
			all.squares += b.squares + (d * d * all.count * b.count) / count;
			all.mean += (d * b.count) / count;
			all.count = count;
			all.min = Math.min(all.min, b.min);
			all.max = Math.max(all.max, b.max);
		}
		if (!all.count) return null;
		const variance = all.squares / all.count;
		return { mean: all.mean, variance, deviation: Math.sqrt(variance), min: all.min, max: all.max, seconds: n * BLOCK_SECONDS };
	}
}

function emptyBlock() {
	return { seen: 0, count: 0, mean: 0, squares: 0, min: Infinity, max: -Infinity };
}
