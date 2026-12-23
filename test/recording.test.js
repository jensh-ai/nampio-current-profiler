import assert from 'node:assert/strict';
import test from 'node:test';
import { CHUNK_SIZE, Decimator, Recording } from '../src/core/recording.js';

function random(n, append = 5000) {
	const recording = new Recording({ sampleRate: 1000 });
	const all = new Float32Array(n);
	const logic = new Uint8Array(n);
	let seed = 7;
	for (let i = 0; i < n; i++) {
		seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
		all[i] = seed % 97 === 0 ? NaN : (seed >>> 8) / 2 ** 24;
		logic[i] = seed >>> 16;
	}
	for (let i = 0; i < n; i += append) recording.append(all.subarray(i, i + append), logic.subarray(i, i + append));
	return { recording, all, logic };
}

function naive(all, logic, from, to) {
	let min = Infinity, max = -Infinity, sum = 0, count = 0, high = 0, low = 0;
	for (let i = from; i < to; i++) {
		if (Number.isNaN(all[i])) continue;
		min = Math.min(min, all[i]); max = Math.max(max, all[i]); sum += all[i]; count++;
		high |= logic[i]; low |= ~logic[i] & 0xff;
	}
	return { min, max, mean: sum / count, count, high, low };
}

test('range statistics match a plain loop, across chunks', () => {
	const n = CHUNK_SIZE + 70001;
	const { recording, all, logic } = random(n);
	assert.equal(recording.length, n);
	for (const [from, to] of [[0, n], [1, n - 1], [63, 65], [5, 6], [4000, 9001], [CHUNK_SIZE - 100, CHUNK_SIZE + 100]]) {
		const s = recording.stats(from, to);
		const e = naive(all, logic, from, to);
		assert.equal(s.min, e.min);
		assert.equal(s.max, e.max);
		assert.equal(s.count, e.count);
		assert.equal(s.high, e.high);
		assert.equal(s.low, e.low);
		assert.ok(Math.abs(s.mean - e.mean) < 1e-9);
		assert.equal(s.lost, to - from - e.count);
	}
	assert.equal(recording.stats(10, 10), null);
});

test('exact bins match range statistics', () => {
	const { recording } = random(20000);
	const bins = recording.bins(137, 19000, 333, true);
	for (let b = 1; b < bins.length - 1; b++) {
		const s = recording.stats((bins.first + b) * 333, (bins.first + b + 1) * 333);
		assert.equal(bins.max[b], Math.fround(s.max));
		assert.ok(Math.abs(bins.mean[b] - s.mean) < 1e-6);
	}
});

test('coarse bins never lose the global maximum', () => {
	const { recording, all } = random(CHUNK_SIZE + 5000);
	const bins = recording.bins(0, recording.length, 100000);
	assert.equal(Math.max(...bins.max), naive(all, new Uint8Array(all.length), 0, all.length).max);
});

test('slice returns the original samples', () => {
	const { recording, all, logic } = random(CHUNK_SIZE + 300);
	const part = recording.slice(CHUNK_SIZE - 10, CHUNK_SIZE + 10);
	assert.deepEqual(part.current, all.slice(CHUNK_SIZE - 10, CHUNK_SIZE + 10));
	assert.deepEqual(part.logic, logic.slice(CHUNK_SIZE - 10, CHUNK_SIZE + 10));
});

test('charge bridges lost samples', () => {
	const recording = new Recording({ sampleRate: 10 });
	recording.append(Float32Array.of(2, 2, NaN, NaN, 2), new Uint8Array(5));
	assert.equal(recording.stats(0, 5).charge, 1);
});

test('decimation averages across packets and keeps short logic pulses', () => {
	const d = new Decimator(4);
	const a = d.push(Float32Array.of(1, 2, 3), Uint8Array.of(0, 1, 0));
	const b = d.push(Float32Array.of(6, NaN, 5, 5, 5), Uint8Array.of(0, 0, 0, 0, 2));
	assert.equal(a.current.length, 0);
	assert.deepEqual([...b.current], [3, 5]);
	assert.deepEqual([...b.logic], [1, 2]);
});
