import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CHUNK_SIZE, Recording } from '../src/core/recording.js';
import { DEFAULTS, Settings } from '../src/core/settings.js';
import { duration, si } from '../src/core/format.js';
import { exportCsv } from '../src/io/csv.js';
import { exportNampio, importNampio } from '../src/io/nampio.js';
import { exportPpk2, fromBitPairs, importPpk2, toBitPairs } from '../src/io/ppk2file.js';
import { crc32, readZip } from '../src/io/zip.js';

function sample(n) {
	const recording = new Recording({ sampleRate: 100000, startTime: 1700000000000, voltage: 3.3 });
	const current = Float32Array.from({ length: n }, (_, i) => (i % 1000 === 5 ? NaN : 1e-6 * (i % 5000)));
	recording.append(current, Uint8Array.from({ length: n }, (_, i) => i));
	recording.addEvent('marker', 'M1', 42);
	return { recording, current };
}

test('native files round-trip, across chunks', async () => {
	const { recording } = sample(CHUNK_SIZE + 1234);
	const copy = await importNampio(await exportNampio(recording));
	assert.equal(copy.length, recording.length);
	assert.deepEqual(copy.meta, recording.meta);
	assert.deepEqual(copy.events, recording.events);
	assert.deepEqual(copy.slice(CHUNK_SIZE - 50, CHUNK_SIZE + 50), recording.slice(CHUNK_SIZE - 50, CHUNK_SIZE + 50));
	assert.deepEqual(copy.stats(0, copy.length), recording.stats(0, recording.length));
});

test('.ppk2 files round-trip', async () => {
	const { recording } = sample(30000);
	const blob = await exportPpk2(recording);
	const copy = await importPpk2(blob);
	assert.equal(copy.length, 30000);
	assert.equal(copy.sampleRate, 100000);
	assert.equal(copy.meta.startTime, 1700000000000);
	assert.ok(Math.abs(copy.at(777) - recording.at(777)) < 1e-10);
	assert.equal(copy.logicAt(777), recording.logicAt(777));
	assert.ok(Number.isNaN(copy.at(5)));
	const map = JSON.parse(new TextDecoder().decode(await (await readZip(blob)).get('minimap.raw').bytes()));
	assert.ok(map.data.length < map.maxNumberOfElements && map.data.min.length === map.data.length);
});

test('bit pairs', () => {
	assert.equal(toBitPairs(0), 0b0101010101010101);
	assert.equal(toBitPairs(255), 0b1010101010101010);
	for (let v = 0; v < 256; v++) assert.equal(fromBitPairs(toBitPairs(v)), v);
});

test('archives are accepted by another ZIP implementation', async (t) => {
	const file = join(mkdtempSync(join(tmpdir(), 'nampio-')), 'a.zip');
	writeFileSync(file, Buffer.from(await (await exportNampio(sample(5000).recording)).arrayBuffer()));
	try {
		execFileSync('unzip', ['-v'], { stdio: 'ignore' });
	} catch {
		return t.skip('unzip is not installed');
	}
	execFileSync('unzip', ['-t', file], { stdio: 'ignore' });
});

test('damaged and foreign files are refused', async () => {
	await assert.rejects(importNampio(new Blob(['hello'])));
	await assert.rejects(importPpk2(await exportNampio(sample(100).recording)));
});

test('crc32 check value', () => {
	assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('csv', async () => {
	const { recording } = sample(10);
	const lines = (await exportCsv(recording).text()).trim().split('\n');
	assert.equal(lines[0], 'Timestamp(ms),Current(uA),D0,D1,D2,D3,D4,D5,D6,D7');
	assert.equal(lines[4], '0.03,3,1,1,0,0,0,0,0,0');
	assert.equal(lines[6], '0.05,,1,0,1,0,0,0,0,0');
	assert.equal(lines.length, 11);
});

test('settings survive damaged storage and reject wrong types', () => {
	const store = (text) => ({ getItem: () => text, setItem() { throw new Error('full'); } });
	assert.equal(new Settings(store('{broken')).get('voltage'), DEFAULTS.voltage);
	const s = new Settings(store('{"voltage":"9","mode":"ampere","evil":1,"panels":{}}'));
	assert.equal(s.get('voltage'), DEFAULTS.voltage);
	assert.equal(s.get('mode'), 'ampere');
	assert.deepEqual(s.get('panels'), []);
	assert.equal(new Settings({ getItem: (k) => (k.endsWith('v1') ? '{"voltage":1.8,"voltageLimit":3.6}' : null) }).get('voltageLimit'), 3.3);
	s.set('voltage', 1.8); // storage is full: still applies
	assert.equal(s.get('voltage'), 1.8);
});

test('formatting', () => {
	assert.equal(si(2.1e-6, 'A'), '2.100 µA');
	assert.equal(si(0.99999e-3, 'A'), '1.000 mA');
	assert.equal(si(0.1234, 'A'), '123.4 mA');
	assert.equal(si(NaN, 'A'), '– A');
	assert.equal(si(-3e-3, 'A'), '-3.000 mA');
	assert.equal(duration(75), '1:15 min');
	assert.equal(duration(3725), '1:02:05 h');
});
