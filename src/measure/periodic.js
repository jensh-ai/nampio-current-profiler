// Finds recurring events (wake-ups, radio bursts, ...) and measures their
// period, jitter, length and charge.
//
//  1. Everything above a threshold is a pulse. The automatic threshold lies
//     between floor and peak on a logarithmic scale, because sleep and active
//     current usually differ by orders of magnitude.
//  2. Pulses separated by gaps much shorter than the others form one event.
//  3. Events of similar charge form a group, so that a frequent small event
//     and a rare large one are measured separately.
//  4. The period is the slope of a line through the start times. Missing
//     events, for example hidden under a larger one, do not disturb it.
import { median, quantile, robustSigma } from './math.js';

const MAX_BINS = 40000;
const MAX_EVENTS = 5000;
const MAX_GROUPS = 4;
const FLOOR_AMPERE = 1e-6; // below this the instrument mostly sees noise
const GROUP_RATIO = 1.7; // neighbouring charges further apart are different kinds

/**
 * @param {{ threshold?: number }} [options] threshold in ampere, automatic if omitted
 * @returns {{ from, to, threshold, base, events: Event[], groups: Group[] } | null}
 *   Event: { start, end, charge, peak, group } in samples and base units
 *   Group: { count, period, frequency, jitter, regular, missed, length, charge, peak, share }
 */
export function analyzePeriodic(recording, from, to, options = {}) {
	from = Math.max(0, Math.round(from));
	to = Math.min(recording.length, Math.round(to));
	if (to - from < 50) return null;
	const size = Math.max(1, Math.ceil((to - from) / MAX_BINS));
	const bins = recording.bins(from, to, size, true);
	const means = bins.mean.filter((v) => v === v);
	if (!means.length) return null;

	// The floor is the most common low level: sleep usually dominates, but even
	// in a busy recording the lower quarter is a usable floor.
	const base = Math.min(median(means), quantile(means, 0.25) * 1.5);
	const quiet = means.filter((v) => v <= base * 2 + FLOOR_AMPERE);
	const noise = robustSigma(quiet);
	const peak = quantile(bins.max.filter((v) => v === v), 0.9995);
	const threshold = options.threshold ?? Math.max(base + 8 * noise, Math.sqrt(Math.max(base, FLOOR_AMPERE) * Math.max(peak, 0)));
	const result = { from, to, threshold, base, automatic: options.threshold === undefined, events: [], groups: [] };
	if (!(peak > threshold)) return result;

	let events = mergeBursts(findPulses(recording, bins, from, to, threshold));
	// A pulse cut off by the range has a wrong start or charge.
	events = events.filter((e) => e.start > from && e.end < to);
	if (events.length > MAX_EVENTS) return { ...result, tooMany: true };
	for (const e of events) {
		const s = recording.stats(e.start, e.end);
		e.charge = (s.mean - base) * s.seconds;
		e.peak = s.max;
	}
	result.events = events;
	result.groups = group(events, recording.sampleRate, to - from);
	return result;
}

function findPulses(recording, bins, from, to, threshold) {
	const pulses = [];
	let open = null;
	for (let b = 0; b <= bins.length; b++) {
		const above = b < bins.length && bins.max[b] > threshold;
		if (above && !open) open = { first: b };
		if (!above && open) {
			const lo = Math.max(from, (bins.first + open.first) * bins.size);
			const hi = Math.min(to, (bins.first + b) * bins.size);
			pulses.push(refine(recording, lo, hi, threshold, bins.size));
			open = null;
			if (pulses.length > MAX_EVENTS * 20) break;
		}
	}
	return pulses;
}

// The bins only locate a pulse roughly; find the exact crossings.
function refine(recording, lo, hi, threshold, size) {
	let start = lo;
	while (start < Math.min(hi, lo + size) - 1 && !(recording.at(start) > threshold)) start++;
	let end = hi;
	while (end > Math.max(start + 1, hi - size) && !(recording.at(end - 1) > threshold)) end--;
	return { start, end };
}

// Sorted gaps between pulses usually fall into two populations. Merge across
// the short ones if there is a clear divide.
function mergeBursts(pulses) {
	if (pulses.length < 3) return pulses;
	const gaps = pulses.slice(1).map((p, i) => Math.max(1, p.start - pulses[i].end));
	const sorted = Float64Array.from(gaps).sort();
	let limit = 0;
	let widest = 4;
	for (let i = 1; i < sorted.length; i++) {
		// Both sides need some support, otherwise a single odd gap decides.
		const ratio = sorted[i] / sorted[i - 1];
		if (ratio > widest && sorted.length - i >= Math.max(2, sorted.length * 0.02)) {
			widest = ratio;
			limit = Math.sqrt(sorted[i] * sorted[i - 1]);
		}
	}
	const events = [{ ...pulses[0] }];
	pulses.slice(1).forEach((p, i) => {
		if (gaps[i] <= limit) events.at(-1).end = p.end;
		else events.push({ ...p });
	});
	return events;
}

function group(events, sampleRate, span) {
	if (events.length < 2) return [];
	const order = events.map((_, i) => i).filter((i) => events[i].charge > 0).sort((a, b) => events[a].charge - events[b].charge);
	const clusters = [];
	for (const i of order) {
		const last = clusters.at(-1);
		if (last && events[i].charge < events[last.at(-1)].charge * GROUP_RATIO) last.push(i);
		else clusters.push([i]);
	}
	return clusters
		.filter((c) => c.length >= 3)
		.sort((a, b) => b.length - a.length)
		.slice(0, MAX_GROUPS)
		.map((indices, g) => {
			const members = indices.sort((a, b) => a - b).map((i) => events[i]);
			for (const e of members) e.group = g;
			const charge = members.reduce((sum, e) => sum + e.charge, 0);
			return {
				count: members.length,
				...timing(members.map((e) => e.start), sampleRate),
				length: median(members.map((e) => e.end - e.start)) / sampleRate,
				charge: charge / members.length,
				peak: median(members.map((e) => e.peak)),
				meanCurrent: charge / (span / sampleRate),
			};
		});
}

function timing(starts, sampleRate) {
	const intervals = starts.slice(1).map((s, i) => s - starts[i]);
	let period = median(intervals);
	let index = [];
	let slope = period;
	let offset = 0;
	// Number the events by the period, fit a line, and repeat with the better period.
	for (let round = 0; round < 3; round++) {
		index = [0];
		intervals.forEach((d) => index.push(index.at(-1) + Math.max(1, Math.round(d / period))));
		const n = starts.length;
		const mk = index.reduce((a, b) => a + b, 0) / n;
		const ms = starts.reduce((a, b) => a + b, 0) / n;
		let num = 0, den = 0;
		starts.forEach((s, i) => { num += (index[i] - mk) * (s - ms); den += (index[i] - mk) ** 2; });
		slope = num / den;
		offset = ms - slope * mk;
		period = slope;
	}
	const residuals = starts.map((s, i) => s - offset - slope * index[i]);
	const jitter = Math.sqrt(residuals.reduce((a, r) => a + r * r, 0) / residuals.length);
	return {
		period: slope / sampleRate,
		frequency: sampleRate / slope,
		jitter: jitter / sampleRate,
		regular: jitter < 0.1 * slope,
		missed: index.at(-1) + 1 - starts.length,
	};
}
