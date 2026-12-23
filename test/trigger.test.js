import assert from 'node:assert/strict';
import test from 'node:test';
import { CHUNK_SIZE, Recording } from '../src/core/recording.js';
import { TriggerScanner, upperBound } from '../src/measure/trigger.js';

const RATE = 10000;
const config = { source: 'current', edge: 'rising', level: 1e-3, quiet: 0.01 };

function record(n, fn, logic = () => 0) {
	const recording = new Recording({ sampleRate: RATE });
	recording.append(Float32Array.from({ length: n }, (_, i) => fn(i)), Uint8Array.from({ length: n }, (_, i) => logic(i)));
	return recording;
}
const find = (recording, options = {}) => new TriggerScanner(recording, { ...config, ...options }).scan();

test('a burst after a long sleep is one trigger point', () => {
	// Three pulses 2 ms apart, every 30 s, reaching over a chunk border
	const r = record(CHUNK_SIZE + 700000, (i) => ([0, 20, 40].some((d) => (i % 300000) - 5000 - d >= 0 && (i % 300000) - 5000 - d < 5) ? 5e-3 : 2e-6));
	assert.deepEqual([...find(r)], [5000, 305000, 605000, 905000]);
	assert.deepEqual(find(r, { quiet: 0 }).slice(0, 4), [5000, 5020, 5040, 305000]);
});

test('falling edge, and the signal has to leave the hysteresis', () => {
	const r = record(5000, (i) => (i % 1000 < 500 ? 5e-3 : 1e-6));
	assert.deepEqual(find(r, { edge: 'falling' }), [500, 1500, 2500, 3500, 4500]);
	// 0.95 mA is within 10 % of the level and does not count as quiet
	assert.deepEqual(find(record(5000, (i) => (i % 1000 < 500 ? 5e-3 : 0.95e-3))), []);
	// A slow rise through the hysteresis still triggers
	assert.deepEqual(find(record(3000, (i) => (i < 1000 ? 0 : (i - 1000) * 1e-5))), [1100]);
});

test('both edges, also while following a running recording', () => {
	const signal = (i) => (i % 1000 < 500 ? 5e-3 : 1e-6);
	const whole = new TriggerScanner(record(3000, signal), { ...config, edge: 'both' });
	assert.deepEqual(whole.scan(), [500, 1000, 1500, 2000, 2500]);
	assert.deepEqual(whole.falling, [true, false, true, false, true]);
	const live = new Recording({ sampleRate: RATE });
	const scanner = new TriggerScanner(live, { ...config, edge: 'both' });
	for (let i = 0; i < 3000; i += 70) {
		const n = Math.min(70, 3000 - i);
		live.append(Float32Array.from({ length: n }, (_, k) => signal(i + k)), new Uint8Array(n));
		scanner.scan();
	}
	assert.deepEqual(scanner.points, whole.points);
	assert.deepEqual(scanner.falling, whole.falling);
	// The quiet time holds for each edge: these pulses are too short to fall from
	assert.deepEqual(find(record(3000, (i) => (i % 1000 < 50 && i > 50 ? 5e-3 : 0)), { edge: 'both' }), [1000, 2000]);
});

test('logic channels', () => {
	const r = record(5000, () => 1e-6, (i) => (i % 1000 >= 700 ? 4 : 1));
	assert.deepEqual(find(r, { source: 'D2' }), [700, 1700, 2700, 3700, 4700]);
	assert.deepEqual(find(r, { source: 'D2', edge: 'falling' }), [1000, 2000, 3000, 4000]);
	assert.deepEqual(find(r, { source: 'D5' }), []);
});

test('searching piece by piece gives the same result as a plain loop', () => {
	let seed = 3;
	const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
	const signal = [];
	while (signal.length < 400000) {
		const value = next() < 0.6 ? 1e-6 : next() * 3e-3;
		for (let k = Math.ceil(next() ** 4 * 9000); k > 0; k--) signal.push(next() < 0.001 ? NaN : value);
	}
	const expected = [];
	let quietSince = -1;
	signal.map(Math.fround).forEach((v, i) => {
		if (Number.isNaN(v)) return;
		if (quietSince < 0) { if (v < 0.9e-3) quietSince = i; }
		else if (v >= 1e-3) { if (i - quietSince >= 100) expected.push(i); quietSince = -1; }
	});
	assert.ok(expected.length > 20);
	assert.deepEqual(find(record(signal.length, (i) => signal[i])), expected);

	const live = new Recording({ sampleRate: RATE });
	const scanner = new TriggerScanner(live, config);
	for (let i = 0; i < signal.length;) {
		const part = signal.slice(i, i + 1 + Math.floor(next() * 5000));
		live.append(Float32Array.from(part), new Uint8Array(part.length));
		scanner.scan();
		i += part.length;
	}
	assert.deepEqual(scanner.points, expected);
});

test('upperBound', () => {
	assert.deepEqual([0, 1, 2, 5, 9].map((v) => upperBound([1, 5, 5], v)), [0, 1, 1, 3, 3]);
});
