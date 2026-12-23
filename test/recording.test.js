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

test('energy counts every part with its own voltage', () => {
	const r = new Recording({ sampleRate: 1000, voltage: 3 });
	const add = (n, v) => r.append(new Float32Array(n).fill(v), new Uint8Array(n));
	add(10000, 10e-3);
	r.addEvent('voltage', '2.50 V').volt = 2.5; // replaced at the same place
	r.addEvent('voltage', '1.80 V').volt = 1.8;
	add(10000, 10e-3);
	const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ${b}`);
	const all = r.energy(0, 20000);
	near(all.value, 0.48);
	assert.deepEqual([all.min, all.max], [1.8, 3]);
	near(r.energy(0, 10000).value, 0.3);
	near(r.energy(9000, 11000).value, 0.048);
	near(r.energy(10000, 1e9).value, 0.18);
	assert.deepEqual(r.voltages(10000, 20000), [{ from: 10000, to: 20000, volt: 1.8 }]);
	assert.equal(r.lastVoltage, 1.8);
	// Off counts as 0 V, but not as one of the voltages
	r.addEvent('output', 'output off').volt = 0;
	add(5000, 1e-6);
	near(r.energy(0, 25000).value, 0.48);
	assert.equal(r.energy(0, 25000).min, 1.8);
	assert.deepEqual(r.energy(21000, 22000), { value: 0, min: 0, max: 0 });
});

test('energy of old recordings: the first voltage is unknown', () => {
	const r = new Recording({ sampleRate: 1000, voltage: 1.8 });
	r.append(new Float32Array(2000).fill(1e-3), new Uint8Array(2000));
	r.addEvent('voltage', '1.80 V', 1000);
	assert.equal(r.energy(0, 2000).value, null);
	assert.equal(r.energy(0, 1000), null);
	assert.ok(Math.abs(r.energy(1000, 2000).value - 1.8e-3) < 1e-9);
	r.meta.voltage = null;
	r.events = [];
	assert.equal(r.energy(0, 2000), null);
});
