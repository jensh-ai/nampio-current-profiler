import assert from 'node:assert/strict';
import test from 'node:test';
import {
	NOMINAL_SHUNTS, StreamDecoder, command, countsToAmpere, defaultCalibration, packSample, parseMetadata,
} from '../src/devices/ppk2/protocol.js';
import { SIMULATED_METADATA, ampereToAdc } from '../src/devices/ppk2/simulator.js';
import { compareVersions, parseVersionString, rateFirmware } from '../src/devices/ppk2/firmware.js';

const words = (list) => new Uint8Array(new Uint32Array(list).buffer);
const ramp = (n, first = 0) => Array.from({ length: n }, (_, k) => packSample(1000, 1, (first + k) & 63, k & 0xff));

test('commands are encoded as documented', () => {
	assert.deepEqual([...command.setVoltage(3000)], [0x0d, 0x0b, 0xb8]);
	assert.deepEqual([...command.setVoltage(800)], [0x0d, 0x03, 0x20]);
	assert.deepEqual([...command.setVoltage(5000)], [0x0d, 0x13, 0x88]);
	assert.deepEqual([...command.setMode('ampere')], [0x11, 1]);
	assert.deepEqual([...command.setMode('source')], [0x11, 2]);
	assert.deepEqual([...command.setOutput(true)], [0x0c, 1]);
});

test('a voltage outside the limits is refused, never clamped', () => {
	for (const mv of [799, 5001, NaN, undefined, -1]) assert.throws(() => command.setVoltage(mv), RangeError);
	assert.throws(() => command.setMode('other'), RangeError);
});

test('metadata is parsed', () => {
	const m = parseMetadata(SIMULATED_METADATA);
	assert.equal(m.calibration.r[0], 1003.3506);
	assert.equal(m.calibration.gs[0], 0); // a reported zero is a value, not "missing"
	assert.equal(m.calibration.i[4], -0.009388455);
	assert.equal(m.voltage, 3);
	assert.equal(m.mode, 'source');
	assert.equal(m.calibrated, true);
	assert.deepEqual(m.warnings, []);
});

test('unusable calibration values fall back and are reported', () => {
	const m = parseMetadata('R0: 0\nR1: 250.0\nR2: -nan\nGI3: 0\n');
	assert.equal(m.calibration.r[0], NOMINAL_SHUNTS[0]);
	assert.equal(m.calibration.r[1], 250);
	assert.equal(m.calibration.r[2], NOMINAL_SHUNTS[2]);
	assert.equal(m.calibration.gi[3], 1);
	assert.ok(m.warnings.some((w) => w.startsWith('R0 is 0')));
	assert.ok(m.warnings.some((w) => w.includes('far from the nominal')));
});

test('conversion with default calibration', () => {
	// 1000 counts over the nominal shunt of range 2, plus the tiny square term
	const x = (1000 * 1.8) / 163840 / 10.15;
	assert.ok(Math.abs(countsToAmpere(defaultCalibration(), 2, 1000, 3) - (x + x * x)) < 1e-15);
});

test('simulator conversion inverts the decoder', () => {
	const { calibration } = parseMetadata(SIMULATED_METADATA);
	for (const [range, ampere] of [[0, 30e-6], [1, 300e-6], [2, 3e-3], [3, 40e-3], [4, 0.4]]) {
		const back = countsToAmpere(calibration, range, ampereToAdc(calibration, range, ampere, 3) * 4, 3);
		assert.ok(Math.abs(back / ampere - 1) < 0.005, `${ampere} A came back as ${back}`);
	}
});

test('samples survive any packet boundary', () => {
	const bytes = words(ramp(200));
	const whole = new StreamDecoder().decode(bytes);
	const decoder = new StreamDecoder();
	const current = [];
	const logic = [];
	for (let i = 0; i < bytes.length; i += 7) {
		const part = decoder.decode(bytes.subarray(i, i + 7));
		current.push(...part.current);
		logic.push(...part.logic);
	}
	assert.equal(current.length, 200);
	assert.deepEqual(current, [...whole.current]);
	assert.deepEqual(logic, [...whole.logic]);
	assert.equal(decoder.lost, 0);
});

test('lost samples become NaN and keep the time', () => {
	const all = ramp(200);
	const decoder = new StreamDecoder();
	const { current } = decoder.decode(words([...all.slice(0, 90), ...all.slice(110)]));
	assert.equal(decoder.lost, 20);
	assert.equal(current.length, 200);
	assert.equal(current.filter((v) => Number.isNaN(v)).length, 20);
	assert.ok(Number.isNaN(current[90]) && Number.isNaN(current[109]) && !Number.isNaN(current[110]));
});

test('a single damaged counter is not a loss', () => {
	const all = ramp(100);
	all[50] = packSample(1000, 1, 7, 0);
	const decoder = new StreamDecoder();
	assert.equal(decoder.decode(words(all)).current.length, 100);
	assert.equal(decoder.lost, 0);
});

test('the decoder finds the sample boundary again', () => {
	const bytes = words(ramp(400));
	const slipped = new Uint8Array(bytes.length - 1);
	slipped.set(bytes.subarray(0, 401));
	slipped.set(bytes.subarray(402), 401);
	const decoder = new StreamDecoder();
	const { current } = decoder.decode(slipped);
	assert.equal(decoder.resyncs, 1);
	const expected = countsToAmpere(defaultCalibration(), 1, 4000, 3);
	assert.ok([...current.slice(-200)].every((v) => Math.abs(v - expected) < 1e-9));
});

test('firmware versions', () => {
	const v = parseVersionString('power_profiler_kit_2 1.2.4-db16a94\0');
	assert.deepEqual([v.application, v.version, v.build], ['power_profiler_kit_2', '1.2.4', 'db16a94']);
	assert.equal(rateFirmware(v).status, 'current');
	assert.equal(rateFirmware(parseVersionString('x 1.1.0')).status, 'older');
	assert.equal(rateFirmware(parseVersionString('x 1.10.0')).status, 'newer');
	assert.equal(rateFirmware(parseVersionString('garbage')).status, 'unknown');
	assert.equal(compareVersions('1.2.4', '1.10.0'), -1);
});
