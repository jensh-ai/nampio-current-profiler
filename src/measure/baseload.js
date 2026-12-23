// Consumption on top of a base load, e.g. "what does this one activity cost?".
//
// The range is read either as a peak, which rises from a floor and returns to
// it, or as a step between two levels. The floor of a peak is a straight line
// between the levels at both ends of the range, so a drifting base load is
// handled too. The levels are medians, which ignores noise and short spikes.
import { median, robustSigma } from './math.js';

const MAX_BINS = 4000;
const MIN_SAMPLES = 4;

/**
 * @param {Recording} recording
 * @param {number} from first sample
 * @param {number} to end of the range
 * @param {'auto'|'peak'|'step'} [mode]
 * @returns null if the range is too short
 */
export function analyzeBaseLoad(recording, from, to, mode = 'auto') {
	from = Math.max(0, Math.round(from));
	to = Math.min(recording.length, Math.round(to));
	if (to - from < MIN_SAMPLES) return null;
	const size = Math.max(1, Math.ceil((to - from) / MAX_BINS));
	const bins = [];
	for (let i = from; i < to; i += size) {
		const s = recording.stats(i, Math.min(to, i + size));
		if (s.count) bins.push({ mid: (s.from + s.to) / 2, width: s.to - s.from, mean: s.mean, max: s.max });
	}
	if (bins.length < MIN_SAMPLES) return null;

	const edge = Math.max(1, Math.min(Math.floor(bins.length / 3), Math.max(3, Math.round(bins.length * 0.02))));
	const head = bins.slice(0, edge);
	const tail = bins.slice(-edge);
	const levelStart = median(head.map((b) => b.mean));
	const levelEnd = median(tail.map((b) => b.mean));
	const detected = classify(bins, levelStart, levelEnd);
	const used = mode === 'auto' ? detected : mode;
	const common = { from, to, mode: used, detected, seconds: (to - from) / recording.sampleRate, lost: recording.stats(from, to).lost };
	return used === 'step'
		? { ...common, ...step(bins) }
		: { ...common, ...peak(recording, from, to, bins, head, tail, levelStart, levelEnd) };
}

// A step ends at a clearly different level than it started, a peak returns.
function classify(bins, start, end) {
	const low = Math.min(start, end);
	const high = Math.max(start, end);
	const over = Float64Array.from(bins, (b) => Math.max(0, b.mean - high, low - b.mean)).sort();
	// Ignore the few highest bins: an inrush spike does not make a step a peak.
	const overshoot = over[Math.max(0, over.length - 1 - Math.max(2, Math.round(over.length * 0.02)))];
	const difference = high - low;
	return difference > 0.2 * high && difference > 0.5 * overshoot ? 'step' : 'peak';
}

function peak(recording, from, to, bins, head, tail, levelStart, levelEnd) {
	const center = (list) => (list[0].mid + list.at(-1).mid) / 2;
	const t0 = center(head);
	const t1 = center(tail);
	const base = (i) => levelStart + (levelEnd - levelStart) * Math.min(1, Math.max(0, (i - t0) / (t1 - t0 || 1)));

	const rate = recording.sampleRate;
	let baseCharge = 0;
	let height = -Infinity;
	for (const b of bins) {
		baseCharge += (base(b.mid) * b.width) / rate;
		height = Math.max(height, b.max - base(b.mid));
	}
	const total = recording.stats(from, to);
	// Active means clearly above the floor and above its noise.
	const noise = robustSigma([...head, ...tail].map((b) => b.mean));
	const meanHeight = Math.max(...bins.map((b) => b.mean - base(b.mid)));
	const threshold = Math.max(0.1 * meanHeight, 4 * noise);
	let activeSamples = 0;
	let activeCharge = 0;
	for (const b of bins) {
		const above = b.mean - base(b.mid);
		if (above <= threshold) continue;
		activeSamples += b.width;
		activeCharge += (above * b.width) / rate;
	}
	const activeSeconds = activeSamples / rate;
	const extraCharge = total.charge - (baseCharge * (to - from)) / bins.reduce((n, b) => n + b.width, 0);
	return {
		// The straight line between the ends only makes sense for similar levels
		uneven: extraCharge < 0 || Math.abs(levelEnd - levelStart) > 0.3 * height,
		baseStart: levelStart,
		baseEnd: levelEnd,
		base: (levelStart + levelEnd) / 2,
		totalCharge: total.charge,
		extraCharge,
		peak: height,
		activeSeconds,
		activeMean: activeSeconds > 0 ? activeCharge / activeSeconds : NaN,
		line: [{ index: from, value: base(from) }, { index: t0, value: levelStart }, { index: t1, value: levelEnd }, { index: to, value: base(to) }],
	};
}

// The split with the smallest squared error of two constant levels.
function step(bins) {
	const n = bins.length;
	const sum = new Float64Array(n + 1);
	const square = new Float64Array(n + 1);
	bins.forEach((b, i) => {
		sum[i + 1] = sum[i] + b.mean;
		square[i + 1] = square[i] + b.mean * b.mean;
	});
	const error = (i, j) => square[j] - square[i] - (sum[j] - sum[i]) ** 2 / (j - i);
	let best = Infinity;
	let split = 2;
	for (let i = 2; i <= n - 2; i++) {
		const e = error(0, i) + error(i, n);
		if (e < best) { best = e; split = i; }
	}
	const before = median(bins.slice(0, split).map((b) => b.mean));
	const after = median(bins.slice(split).map((b) => b.mean));
	const at = (bins[split - 1].mid + bins[split].mid) / 2;
	return {
		before, after, jump: after - before, at,
		line: [{ index: bins[0].mid, value: before }, { index: at, value: before }, { index: at, value: after }, { index: bins.at(-1).mid, value: after }],
	};
}
