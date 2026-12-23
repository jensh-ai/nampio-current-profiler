import assert from 'node:assert/strict';
import test from 'node:test';
import { Recording } from '../src/core/recording.js';
import { analyzeBaseLoad } from '../src/measure/baseload.js';
import { analyzeHistogram, bars, percentile, shareBelow, valueAt } from '../src/measure/histogram.js';
import { analyzePeriodic } from '../src/measure/periodic.js';

function synth(seconds, rate, fn) {
	const recording = new Recording({ sampleRate: rate });
	const n = Math.round(seconds * rate);
	recording.append(Float32Array.from({ length: n }, (_, i) => fn(i / rate)), new Uint8Array(n));
	return recording;
}
const close = (a, b, tolerance) => assert.ok(Math.abs(a / b - 1) < tolerance, `${a} is not close to ${b}`);
const wobble = (t) => 0.02 * Math.sin(t * 7919);

test('a peak on a drifting base load', () => {
	const r = synth(10, 10000, (t) => (5 + 0.1 * t) * 1e-3 + (t > 4 && t < 6 ? 20e-3 : 0));
	const a = analyzeBaseLoad(r, 0, r.length);
	assert.equal(a.shape, 'peak');
	close(a.extraCharge, 40e-3, 0.01);
	close(a.activeSeconds, 2, 0.01);
	close(a.activeMean, 20e-3, 0.01);
	close(a.peak, 20e-3, 0.01);
	close(a.base, 5.5e-3, 0.02);
	assert.equal(a.uneven, false);
	assert.equal(analyzeBaseLoad(r, 50000, r.length, 'pulse').uneven, true); // starts inside the peak
});

test('the energy of a pulse follows the voltage', () => {
	const r = synth(10, 10000, (t) => 2e-3 + (t > 4 && t < 6 ? 10e-3 : 0));
	r.meta.voltage = 3;
	close(analyzeBaseLoad(r, 0, r.length).extraEnergy.value, 60e-3, 0.01);
	r.addEvent('voltage', '2.00 V', 50000).volt = 2;
	close(analyzeBaseLoad(r, 0, r.length).extraEnergy.value, 50e-3, 0.01);
});

test('a dip is a pulse below the base load', () => {
	const r = synth(10, 10000, (t) => 30e-3 - (t > 4 && t < 6 ? 20e-3 : 0) - (t > 5 && t < 5.001 ? 5e-3 : 0));
	const a = analyzeBaseLoad(r, 0, r.length);
	assert.equal(a.shape, 'dip');
	close(a.extraCharge, 40e-3, 0.01);
	close(a.activeMean, 20e-3, 0.01);
	close(a.activeSeconds, 2, 0.01);
	close(a.peak, 25e-3, 0.01);
	assert.equal(a.uneven, false);
	assert.equal(a.areas.length, 1);
	close(a.areas[0].levelFrom, 10e-3, 0.01);
	close(a.areas[0].baseFrom, 30e-3, 0.01);
	close(a.areas[0].from, 40000, 0.01);
});

test('every pulse gets its own area, together they hold the active charge', () => {
	const r = synth(10, 10000, (t) => 1e-3 + (t > 1 && t < 9 && t % 1 < 0.25 ? 8e-3 : 0));
	const a = analyzeBaseLoad(r, 0, r.length);
	assert.equal(a.shape, 'peak');
	assert.equal(a.areas.length, 8);
	const charge = a.areas.reduce((sum, x) => sum + ((x.to - x.from) / 10000) * (x.levelFrom - x.baseFrom), 0);
	close(charge, a.extraCharge, 0.01);
});

test('a step is recognised, even with an inrush spike', () => {
	const r = synth(4, 10000, (t) => (t < 1.5 ? 2e-3 : 12e-3) + (t > 1.5 && t < 1.501 ? 0.3 : 0));
	const a = analyzeBaseLoad(r, 0, r.length);
	assert.equal(a.shape, 'step');
	close(a.jump, 10e-3, 0.01);
	close(a.at / 10000, 1.5, 0.01);
	assert.equal(analyzeBaseLoad(r, 0, r.length, 'pulse').kind, 'pulse');
	assert.equal(analyzeBaseLoad(r, 0, 3), null);
});

test('period, length and charge of simple events', () => {
	const r = synth(20, 10000, (t) => (t % 0.5 > 0.2 && t % 0.5 < 0.21 ? 10e-3 : 5e-6 * (1 + wobble(t))));
	const a = analyzePeriodic(r, 0, r.length);
	assert.equal(a.groups.length, 1);
	const [g] = a.groups;
	close(g.period, 0.5, 0.0005);
	close(g.length, 0.01, 0.05);
	close(g.charge, 100e-6, 0.05);
	assert.equal(g.count, 40);
	assert.ok(g.regular && g.jitter < 2e-4);
});

test('bursts count as one event, two kinds of events are separated', () => {
	const r = synth(30, 20000, (t) => {
		const adv = (t % 0.25) * 1000;
		const big = t % 5;
		if (big > 2 && big < 2.4) return 80e-3;
		for (const s of [10, 12, 14]) if (adv > s && adv < s + 0.5) return 5e-3;
		return 2e-6 * (1 + wobble(t));
	});
	const a = analyzePeriodic(r, 0, r.length);
	assert.equal(a.groups.length, 2);
	const [small, big] = a.groups;
	close(small.period, 0.25, 0.001);
	close(small.length, 0.0045, 0.1);
	assert.ok(small.missed > 0); // hidden below the large event
	close(big.period, 5, 0.002);
	assert.equal(big.count, 6);
	close(big.charge, 32e-3, 0.05);
});

test('nothing periodic in a constant current', () => {
	const r = synth(5, 10000, (t) => 3e-3 * (1 + wobble(t)));
	assert.equal(analyzePeriodic(r, 0, r.length).groups.length, 0);
});

test('a manual threshold is honoured', () => {
	const r = synth(5, 10000, (t) => (t % 1 < 0.1 && t > 0.5 ? 8e-3 : t % 0.1 < 0.01 ? 3e-3 : 1e-3));
	const a = analyzePeriodic(r, 0, r.length, { threshold: 5e-3 });
	assert.equal(a.events.length, 4);
	close(a.groups[0].period, 1, 0.001);
});

test('histogram: every sample is in the right bar, on both scales', () => {
	const r = synth(30, 10000, (t) => (t % 7 < 0.001 ? NaN : 2e-6 * 10 ** (4 * wobble(t * 1.7) ** 2 + (t % 1 < 0.1 ? 1 : 0))));
	const [from, to] = [77, r.length - 1234];
	const valid = [...r.slice(from, to).current].filter((v) => !Number.isNaN(v));
	for (const scale of ['linear', 'log']) {
		const h = analyzeHistogram(r, from, to, scale);
		assert.equal(h.total, valid.length);
		const counts = bars(h, 50);
		assert.equal(counts.reduce((a, b) => a + b, h.floor), valid.length);
		for (let b = 0; b < 50; b++) {
			// Borders are exact to 0.02 % of the value
			const inside = (slack) => valid.filter((v) => v >= valueAt(h, b / 50) * (1 - slack) && v <= valueAt(h, (b + 1) / 50) * (1 + slack)).length;
			assert.ok(counts[b] <= inside(2e-4) && counts[b] >= inside(-2e-4), `${scale} bar ${b}`);
		}
		valid.sort((a, b) => a - b);
		for (const q of [0.05, 0.5, 0.95]) {
			close(percentile(h, q), valid[Math.floor(q * valid.length)], 0.02);
			assert.ok(Math.abs(shareBelow(h, percentile(h, q)) - q) < 1e-6);
		}
		assert.ok(Math.abs(shareBelow(h, h.max) - 1) < 1e-9);
		assert.ok(shareBelow(h, h.min) < 1e-3);
	}
});

test('histogram: floor, automatic scale and constant values', () => {
	const sleepy = synth(4, 10000, (t) => (t % 1 < 0.1 ? 10e-3 : t % 1 < 0.7 ? -20e-9 : 5e-6));
	const h = analyzeHistogram(sleepy, 0, sleepy.length);
	assert.equal(h.scale, 'log');
	close(h.floor / h.total, 0.6, 0.01);
	assert.equal(percentile(h, 0.5), -Infinity);
	close(percentile(h, 0.8), 5e-6, 0.01);
	assert.equal(analyzeHistogram(synth(1, 1000, (t) => 5e-3 * (1 + 0.01 * wobble(t))), 0, 1000).scale, 'linear');
	for (const value of [0, 3e-3, -1e-6, 1e-7]) {
		for (const scale of ['auto', 'log', 'linear']) {
			const c = analyzeHistogram(synth(1, 1000, () => value), 0, 1000, scale);
			assert.equal(c.cells.reduce((a, b) => a + b, c.floor), 1000);
			assert.ok(Math.abs(percentile(c, 0.5) - value) < 1e-9);
		}
	}
	assert.equal(analyzeHistogram(synth(1, 1000, () => NaN), 0, 1000), null);
});
