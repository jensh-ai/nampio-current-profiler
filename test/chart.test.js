import assert from 'node:assert/strict';
import test from 'node:test';
import { FLOOR_STRIP, LOG_FLOOR, logFraction, logValue } from '../src/ui/chart.js';

const height = 400;
const strip = FLOOR_STRIP / height;

test('values at or below the floor share the strip', () => {
	const axis = { min: 10 ** -7, max: 0.1 };
	for (const v of [LOG_FLOOR, 5e-8, 0, -5e-8, -1]) assert.equal(logFraction(v, axis, height), strip / 2);
	// Everything above is outside of the strip
	assert.ok(logFraction(1.001e-7, axis, height) > strip);
	assert.ok(Math.abs(logFraction(0.1, axis, height) - 1) < 1e-12);
	assert.ok(Math.abs(logFraction(1e-4, axis, height) - (strip + (1 - strip) / 2)) < 1e-12);
});

test('an axis that ends above the floor has no strip', () => {
	const axis = { min: 1e-6, max: 1e-2 };
	assert.ok(Math.abs(logFraction(1e-4, axis, height) - 0.5) < 1e-12);
	assert.ok(logFraction(0, axis, height) < 0); // below the visible range
});

test('position and value are inverse', () => {
	for (const axis of [{ min: 1e-7, max: 1 }, { min: 1e-5, max: 0.1 }]) {
		for (const v of [2e-5, 1e-3, 0.09]) assert.ok(Math.abs(logValue(logFraction(v, axis, height), axis, height) / v - 1) < 1e-9);
	}
	assert.equal(logValue(0, { min: 1e-7, max: 1 }, height), 1e-7);
});
