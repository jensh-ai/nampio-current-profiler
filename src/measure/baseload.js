// Consumption on top of a base load, e.g. "what does this one activity cost?".
//
// The range is read either as a pulse, which leaves the base load and returns
// to it, or as a step between two levels. A pulse is a peak above the base load
// or a dip below it. The base load of a pulse is a straight line between the
// levels at both ends of the range, so drift is handled too. The levels are
// medians, which ignores noise and short spikes.
import { median, robustSigma } from './math.js';

const MAX_BINS = 4000;
const MIN_SAMPLES = 4;
const MAX_AREAS = 500; // more pulses than this are not outlined

/**
 * @param {Recording} recording
 * @param {number} from first sample
 * @param {number} to end of the range
 * @param {'auto'|'pulse'|'step'} [mode]
 * @returns null if the range is too short, otherwise `kind` is 'pulse' or 'step'
 *   and `shape` is 'peak', 'dip' or 'step'
 */
export function analyzeBaseLoad(recording, from, to, mode = 'auto') {
	from = Math.max(0, Math.round(from));
	to = Math.min(recording.length, Math.round(to));
	if (to - from < MIN_SAMPLES) return null;
	const size = Math.max(1, Math.ceil((to - from) / MAX_BINS));
	const bins = [];
	for (let i = from; i < to; i += size) {
		const s = recording.stats(i, Math.min(to, i + size));
		if (s.count) bins.push({ mid: (s.from + s.to) / 2, width: s.to - s.from, mean: s.mean, min: s.min, max: s.max });
	}
	if (bins.length < MIN_SAMPLES) return null;

	const edge = Math.max(1, Math.min(Math.floor(bins.length / 3), Math.max(3, Math.round(bins.length * 0.02))));
	const head = bins.slice(0, edge);
	const tail = bins.slice(-edge);
	const levelStart = median(head.map((b) => b.mean));
	const levelEnd = median(tail.map((b) => b.mean));
	const detected = classify(bins, levelStart, levelEnd);
	const used = mode === 'auto' ? detected : mode;
	const common = { from, to, kind: used, detected, seconds: (to - from) / recording.sampleRate, lost: recording.stats(from, to).lost };
	return used === 'step'
		? { ...common, shape: 'step', ...step(bins) }
		: { ...common, ...pulse(recording, from, to, bins, head, tail, levelStart, levelEnd) };
}

// A step ends at a clearly different level than it started, a pulse returns.
function classify(bins, start, end) {
	const low = Math.min(start, end);
	const high = Math.max(start, end);
	const over = Float64Array.from(bins, (b) => Math.max(0, b.mean - high, low - b.mean)).sort();
	// Ignore the few highest bins: an inrush spike does not make a step a pulse.
	const overshoot = over[Math.max(0, over.length - 1 - Math.max(2, Math.round(over.length * 0.02)))];
	const difference = high - low;
	return difference > 0.2 * high && difference > 0.5 * overshoot ? 'step' : 'pulse';
}

function pulse(recording, from, to, bins, head, tail, levelStart, levelEnd) {
	const center = (list) => (list[0].mid + list.at(-1).mid) / 2;
	const t0 = center(head);
	const t1 = center(tail);
	const base = (i) => levelStart + (levelEnd - levelStart) * Math.min(1, Math.max(0, (i - t0) / (t1 - t0 || 1)));

	const rate = recording.sampleRate;
	const noise = robustSigma([...head, ...tail].map((b) => b.mean));
	// Exact integral of the base line, which is straight between its corners
	const baseCharge = (a, b) => {
		const corners = [a, Math.min(b, Math.max(a, t0)), Math.min(b, Math.max(a, t1)), b];
		let sum = 0;
		for (let k = 1; k < corners.length; k++) sum += ((base(corners[k - 1]) + base(corners[k])) / 2) * (corners[k] - corners[k - 1]);
		return sum / rate;
	};
	let above = 0;
	let below = 0;
	for (const b of bins) {
		const d = b.mean - base(b.mid);
		if (d > 4 * noise) above += d * b.width;
		if (d < -4 * noise) below -= d * b.width;
	}
	const sign = below > above ? -1 : 1;
	// From here on, distances count in the direction of the pulse.
	const distance = (b) => sign * (b.mean - base(b.mid));
	const height = Math.max(...bins.map((b) => sign * ((sign > 0 ? b.max : b.min) - base(b.mid))));

	// Active means clearly away from the base load and from its noise.
	const threshold = Math.max(0.1 * Math.max(...bins.map(distance)), 4 * noise);
	const runs = [];
	let activeSamples = 0;
	let activeCharge = 0;
	let previous = false;
	for (const b of bins) {
		const active = distance(b) > threshold;
		if (active) {
			activeSamples += b.width;
			activeCharge += (distance(b) * b.width) / rate;
			if (previous) runs.at(-1).to = b.mid + b.width / 2;
			else runs.push({ from: b.mid - b.width / 2, to: b.mid + b.width / 2 });
		}
		previous = active;
	}
	const activeSeconds = activeSamples / rate;
	const activeMean = activeSeconds > 0 ? activeCharge / activeSeconds : NaN;
	const total = recording.stats(from, to);
	const extra = (a, b) => sign * (recording.stats(a, b).charge - baseCharge(a, b));
	const extraCharge = extra(from, to);
	return {
		shape: sign > 0 ? 'peak' : 'dip',
		// The straight line between the ends only makes sense for similar levels
		uneven: extraCharge < 0 || Math.abs(levelEnd - levelStart) > 0.3 * height,
		baseStart: levelStart,
		baseEnd: levelEnd,
		base: (levelStart + levelEnd) / 2,
		totalCharge: total.charge,
		extraCharge, // positive in the direction of the pulse, like the following
		extraEnergy: recording.energy(from, to, extra), // see Recording.energy()
		peak: height,
		activeSeconds,
		activeMean,
		line: [{ index: from, value: base(from) }, { index: t0, value: levelStart }, { index: t1, value: levelEnd }, { index: to, value: base(to) }],
		// Rectangles with the mean height; together they have the active charge.
		areas: runs.length > MAX_AREAS ? [] : runs.map((r) => ({
			from: r.from, to: r.to,
			baseFrom: base(r.from), baseTo: base(r.to),
			levelFrom: base(r.from) + sign * activeMean, levelTo: base(r.to) + sign * activeMean,
		})),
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
