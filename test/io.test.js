import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import { join } from 'node:path';
import test from 'node:test';
import { CHUNK_SIZE, Recording } from '../src/core/recording.js';
import { DEFAULTS, Settings } from '../src/core/settings.js';
import { duration, si } from '../src/core/format.js';
import { exportCsv } from '../src/io/csv.js';
import { exportNampio, importNampio } from '../src/io/nampio.js';
import { exportPpk2, fromBitPairs, importPpk2, toBitPairs } from '../src/io/ppk2file.js';
import { importPpk } from '../src/io/ppkfile.js';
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
	assert.equal(new Settings(store(null)).firstUse, true);
	assert.equal(new Settings(store('{"voltage":1.8}')).firstUse, false);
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

// A .ppk file with a ring buffer of `size` places, `total` samples were recorded
function oldFile({ size, total, logic = true }) {
	const int = (name, value) => { const b = Buffer.alloc(name.length + 6); b[0] = 0x10; b.write(name, 1); b.writeInt32LE(value, name.length + 2); return b; };
	const doc = (...fields) => { const body = Buffer.concat([...fields, Buffer.alloc(1)]); const n = Buffer.alloc(4); n.writeInt32LE(body.length + 4); return Buffer.concat([n, body]); };
	const options = doc(int('samplingTime', 100), int('samplesPerSecond', 10000), int('index', total % size), int('timestamp', total * 100));
	const header = doc(Buffer.from('\x03options\0'), options, Buffer.from('\x0anothing\0'), int('version', 1));
	const data = new Float32Array(size).fill(NaN);
	const bits = new Uint16Array(size);
	for (let i = 0; i < total; i++) { data[i % size] = i; bits[i % size] = toBitPairs(i & 0xff); }
	const part = (a) => { const n = Buffer.alloc(4); n.writeUInt32LE(a.byteLength); return [n, Buffer.from(a.buffer)]; };
	return new Blob([deflateRawSync(Buffer.concat([header, ...part(data), ...(logic ? part(bits) : [])]))]);
}

test('old .ppk files: partly used, full and overwritten buffer, no logic', async () => {
	for (const [size, total, first] of [[600000, 300001, 0], [300000, 300000, 0], [300000, 700000, 400000]]) {
		const r = await importPpk(oldFile({ size, total }));
		assert.equal(r.sampleRate, 10000);
		assert.equal(r.length, total - first);
		for (const i of [0, 1, 262143, 262144, r.length - 1]) {
			assert.ok(Math.abs(r.at(i) / 1e-6 - (first + i)) < 0.1, `${size} ${total} ${i}: ${r.at(i)}`);
			assert.equal(r.logicAt(i), (first + i) & 0xff);
		}
		assert.equal(r.stats(0, r.length).lost, 0);
	}
	const plain = await importPpk(oldFile({ size: 1000, total: 500, logic: false }));
	assert.equal(plain.length, 500);
	assert.equal(plain.logicAt(3), 0);
	await assert.rejects(importPpk(new Blob(['PuTTY-User-Key-File-2: ssh-rsa'])), /not a recording/);
});
