import assert from 'node:assert/strict';
import test from 'node:test';
import { MeterStats } from '../src/measure/meter.js';

test('mean, deviation and extremes match a plain calculation', () => {
	const rate = 1000;
	const all = Float32Array.from({ length: 5000 }, (_, i) => (i % 401 === 0 ? NaN : 0.1 + 1e-6 * Math.sin(i * 1.7) + i * 1e-9));
	const stats = new MeterStats(rate, 2);
	for (let i = 0; i < all.length; i += 37) stats.push(all.subarray(i, i + 37));
	const last = [...all.slice(3000)].filter((v) => !Number.isNaN(v));
	const mean = last.reduce((a, b) => a + b, 0) / last.length;
	const variance = last.reduce((a, v) => a + (v - mean) ** 2, 0) / last.length;
	const s = stats.read(2);
	assert.equal(s.seconds, 2);
	assert.ok(Math.abs(s.mean - mean) < 1e-15);
	assert.ok(Math.abs(s.deviation / Math.sqrt(variance) - 1) < 1e-6);
	assert.equal(s.max, Math.max(...last));
	assert.equal(s.min, Math.min(...last));
});

test('the reading follows quickly, the deviation looks back', () => {
	const stats = new MeterStats(1000, 2);
	stats.push(new Float32Array(1900).fill(1));
	stats.push(new Float32Array(100).fill(3));
	assert.equal(stats.read(0.1).mean, 3);
	assert.equal(stats.read(0.1).deviation, 0);
	assert.ok(Math.abs(stats.read(2).deviation ** 2 - 0.19) < 1e-9); // 0.05 * 0.95 * 2²
	stats.push(new Float32Array(2000).fill(3));
	assert.equal(stats.read(2).deviation, 0);
});

test('nothing to show yet, or only lost samples', () => {
	const stats = new MeterStats(1000);
	assert.equal(stats.read(2), null);
	stats.push(new Float32Array(50).fill(NaN));
	assert.equal(stats.read(2), null);
});
