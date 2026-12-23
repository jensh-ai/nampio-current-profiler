// End-to-end check in a real browser, including a PPK2 emulated behind the
// Web Serial and WebUSB interfaces. Not part of `npm test`, because it needs
// Playwright, which this project deliberately does not depend on:
//   NODE_PATH=$(npm root -g) node test/browser/run.mjs
// Screenshots are written to test/browser/out/.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const PORT = 8123;
const URL_ = `http://localhost:${PORT}/`;
const OUT = new URL('./out/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

// Runs in the page before the app: a fake serial port and USB device.
function emulateHardware() {
	const log = (window.__sent = []);
	class FakePort {
		constructor(silent) { this.silent = silent; }
		getInfo() { return { usbVendorId: 0x1915, usbProductId: 0xc00a }; }
		async open() {
			const { Ppk2Simulator, SIMULATED_METADATA } = await import('/src/devices/ppk2/simulator.js');
			const { parseMetadata } = await import('/src/devices/ppk2/protocol.js');
			const { sensorNode } = await import('/src/devices/demo/signal.js');
			const sim = (this.sim = new Ppk2Simulator(sensorNode(), parseMetadata(SIMULATED_METADATA).calibration));
			this.readable = new ReadableStream({
				start: (controller) => {
					this.controller = controller;
					// Odd packet sizes, as they can come from the USB stack
					sim.onData = (data) => { for (let i = 0; i < data.length; i += 1021) controller.enqueue(data.slice(i, i + 1021)); };
				},
			});
			this.writable = new WritableStream({ write: (data) => { log.push([...data]); if (!this.silent) return sim.write(data); } });
		}
		async setSignals() {}
		async close() { this.sim?.close(); this.readable = null; }
		unplug() { this.sim.close(); const c = this.controller; this.readable = null; c.error(new DOMException('gone', 'NetworkError')); }
	}
	const serial = new EventTarget();
	window.__port = new FakePort(false);
	window.__granted = [];
	serial.getPorts = async () => window.__granted;
	serial.requestPort = async () => (window.__choose ?? (() => window.__port))();
	window.FakePort = FakePort;
	Object.defineProperty(navigator, 'serial', { value: serial });
	window.__usb = [];
	const usbDevice = {
		vendorId: 0x1915, productId: 0xc00a,
		configuration: { interfaces: [{ interfaceNumber: 0, alternates: [{ interfaceClass: 2, interfaceSubclass: 2, interfaceProtocol: 1 }] }, { interfaceNumber: 4, alternates: [{ interfaceClass: 255, interfaceSubclass: 1, interfaceProtocol: 1 }] }] },
		open: async () => {}, close: async () => {}, claimInterface: async () => {}, releaseInterface: async () => {},
		controlTransferIn: async (setup) => { window.__usb.push(setup); return { status: 'ok', data: new DataView(new TextEncoder().encode('power_profiler_kit_2 1.2.4-db16a94\0').buffer) }; },
	};
	Object.defineProperty(navigator, 'usb', { value: { getDevices: async () => [], requestDevice: async () => usbDevice } });
}

const server = spawn(process.execPath, ['scripts/serve.mjs', String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve) => server.stdout.once('data', resolve));
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const problems = [];

async function open(options = {}, { hardware = false, firstUse = false } = {}) {
	const context = await browser.newContext({ viewport: { width: 1360, height: 820 }, acceptDownloads: true, ...options });
	const page = await context.newPage();
	page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
	page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
	if (hardware) await page.addInitScript(emulateHardware);
	// Most tests open the panels they need
	if (!firstUse) await page.addInitScript(() => { localStorage['nampio.settings.v2'] ??= '{"panels":[]}'; });
	await page.goto(URL_);
	return { context, page };
}
const text = (page, selector) => page.locator(selector).first().innerText();
// innerWidth grows with the content on mobile, so compare with the real screen
const wide = (page) => page.evaluate((width) => document.documentElement.scrollWidth - width, page.viewportSize().width);

const steps = {
	async 'demo: records, follows, measures'() {
		const { context, page } = await open();
		await page.screenshot({ path: `${OUT}start.png` });
		await page.click('#emptyDemo');
		await page.waitForFunction(() => /[4-9]\.\d+ s/.test(document.querySelector('#statusRight').textContent), null, { timeout: 15000 });
		assert.match(await text(page, '#readWindow'), /Average/);
		assert.equal(await page.getAttribute('#live', 'aria-pressed'), 'true');
		await page.click('#setupMenu');
		for (const n of ['D0', 'D1', 'D2']) await page.click(`.menu-channels button:text-is("${n}")`);
		await page.keyboard.press('Escape');
		await page.click('#measureMenu');
		await page.click('.menu-item:has-text("Periodic events")');
		await page.waitForSelector('.panel .group', { timeout: 8000 });
		await page.waitForTimeout(6000);
		await page.click('#run');
		await page.waitForFunction(() => document.querySelector('#runLabel').textContent === 'Start');
		await page.click('#fit');
		await page.click('#ylog');
		await page.waitForTimeout(800);
		assert.match(await text(page, '.panel .group'), /Period\s*250\.0\d* ms/);
		await page.screenshot({ path: `${OUT}demo-periodic.png` });
		await page.click('#ylog');

		// Zoom with the wheel, select with shift + drag
		const box = await page.locator('#chart').boundingBox();
		await page.mouse.move(box.x + box.width * 0.5, box.y + 100);
		for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -120);
		await page.keyboard.down('Shift');
		await page.mouse.move(box.x + box.width * 0.3, box.y + 100);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * 0.6, box.y + 120, { steps: 5 });
		await page.mouse.up();
		await page.keyboard.up('Shift');
		await page.waitForSelector('#readSelection.active');
		await page.click('#measureMenu');
		await page.click('.menu-item:has-text("Above or below")');
		await page.waitForTimeout(500);
		assert.match(await text(page, '#panels'), /Charge (above|below) base|Step/);
		await page.screenshot({ path: `${OUT}demo-selection.png` });

		// Export and import both formats, then reload
		for (const [label, extension] of [['Recording', 'nampio'], ['For Nordic Power Profiler', 'ppk2']]) {
			await page.click('#fileMenu');
			const [file] = await Promise.all([page.waitForEvent('download'), page.click(`.menu-item:has-text("${label}")`)]);
			const path = `${OUT}export.${extension}`;
			await file.saveAs(path);
			assert.ok(readFileSync(path).length > 10000);
			const before = await text(page, '#statusRight');
			await page.setInputFiles('#filePicker', path);
			await page.waitForTimeout(1500);
			assert.equal(await text(page, '#statusRight'), before);
		}
		const before = await text(page, '#statusRight');
		await page.reload();
		await page.waitForFunction((t) => document.querySelector('#statusRight').textContent === t, before, { timeout: 8000 });
		assert.equal(await page.locator('.panel').count(), 2);
		await context.close();
	},

	async 'hardware: connect, supply, measure, firmware'() {
		const { context, page } = await open({}, { hardware: true });
		await page.fill('#voltage', '1,8');
		await page.press('#voltage', 'Enter');
		await page.click('#connect');
		await page.click('.menu-item:has-text("Nordic PPK2")');
		await page.waitForFunction(() => document.querySelector('#connectLabel').textContent === 'PPK2');
		let sent = await page.evaluate(() => window.__sent);
		// The saved voltage is set and the output stays off
		assert.deepEqual(sent.at(0), [0x07]);
		assert.deepEqual(sent.at(1), [0x19]);
		assert.ok(sent.some((c) => c[0] === 0x0d && ((c[1] << 8) | c[2]) === 1800));
		assert.ok(!sent.some((c) => c[0] === 0x0c && c[1] === 1));
		assert.equal(await page.getAttribute('#output', 'aria-pressed'), 'false');

		await page.fill('#voltage', '3.5'); // above the limit of 3.3 V
		await page.press('#voltage', 'Enter');
		sent = await page.evaluate(() => window.__sent);
		assert.ok(!sent.some((c) => c[0] === 0x0d && ((c[1] << 8) | c[2]) > 3300));
		assert.equal(await page.inputValue('#voltage'), '1.80');

		await page.click('#output');
		await page.click('#run');
		await page.waitForTimeout(3000);
		const status = await text(page, '#statusRight');
		assert.ok(parseFloat(status) > 2 && !status.includes('lost'), status);

		await page.click('#firmware');
		await page.click('.dialog button:has-text("Read version")');
		await page.waitForSelector('.dialog:has-text("db16a94")');
		await page.screenshot({ path: `${OUT}firmware.png` });
		await page.click('.dialog button:has-text("Close")');
		assert.equal(await text(page, '#firmware'), 'FW 1.2.4');
		assert.deepEqual((await page.evaluate(() => window.__usb)).map((s) => s.request), [8]);

		await page.click('#connect');
		await page.click('.menu-item:has-text("Calibration")');
		await page.waitForSelector('.dialog table');
		await page.screenshot({ path: `${OUT}calibration.png` });
		await page.click('.dialog button:has-text("Close")');

		await page.evaluate(() => window.__port.unplug());
		await page.waitForSelector('.toast.error:has-text("unplugged")');
		assert.equal(await text(page, '#connectLabel'), 'Connect');
		assert.ok(parseFloat(await text(page, '#statusRight')) > 2);
		await context.close();
	},

	async 'hardware: wrong port, then automatic reconnect past it'() {
		const { context, page } = await open({}, { hardware: true });
		await page.evaluate(() => { window.__choose = () => new window.FakePort(true); });
		await page.click('#emptyConnect');
		await page.waitForSelector('.toast.error:has-text("two serial ports")', { timeout: 10000 });
		await page.evaluate(() => {
			window.__granted = [new window.FakePort(true), window.__port];
			navigator.serial.dispatchEvent(new Event('connect'));
		});
		await page.waitForFunction(() => document.querySelector('#connectLabel').textContent === 'PPK2', null, { timeout: 12000 });
		await page.click('#connect');
		await page.click('.menu-item:has-text("Disconnect")');
		await page.waitForFunction(() => document.querySelector('#connectLabel').textContent === 'Connect');
		await context.close();
	},

	async 'hardware: the output survives disconnecting and reconnecting'() {
		const { context, page } = await open({}, { hardware: true });
		const connected = (label) => page.waitForFunction((l) => document.querySelector('#connectLabel').textContent === l, label);
		const outputCommands = () => page.evaluate(() => window.__sent.filter((c) => c[0] === 0x0c));
		await page.click('#emptyConnect');
		await connected('PPK2');
		await page.click('#output');
		await page.waitForSelector('#output[aria-pressed="true"]');
		await page.evaluate(() => { window.__sent.length = 0; });
		await page.click('#connect');
		await page.click('.menu-item:has-text("Disconnect")');
		await connected('Connect');
		await page.click('#connect');
		await page.click('.menu-item:has-text("Nordic PPK2")');
		await connected('PPK2');
		// Neither step touched the output, and the app admits what it cannot know
		assert.deepEqual(await outputCommands(), []);
		assert.equal(await text(page, '#outputState'), '?');
		await page.click('#output');
		await page.click('.dialog button:has-text("Switch off")');
		await page.waitForSelector('#output[aria-pressed="false"]');
		assert.deepEqual(await outputCommands(), [[0x0c, 0]]);

		// After unplugging, the output is certainly off
		await page.click('#output');
		await page.waitForSelector('#output[aria-pressed="true"]');
		await page.evaluate(() => window.__port.unplug());
		await connected('Connect');
		await page.click('#connect');
		await page.click('.menu-item:has-text("Nordic PPK2")');
		await connected('PPK2');
		assert.equal(await text(page, '#outputState'), 'off');
		await context.close();
	},

	async 'trigger: jump, drag the level, follow, stop after one'() {
		const { context, page } = await open();
		await page.click('#emptyDemo');
		await page.click('#trigger');
		await page.waitForFunction(() => /^([5-9]|1\d)\.\d+ s/.test(document.querySelector('#statusRight').textContent));
		await page.click('#run');
		await page.click('.spans button:text-is("100 ms")');
		await page.click('#fit');
		await page.click('.spans button:text-is("100 ms")');
		const position = () => text(page, '.trigger-position');
		const total = Number((await position()).split('/').at(-1));
		assert.ok(total > 10 && total < 40, `${total} trigger points`);
		// Walk back to the first and forward to the last point
		for (let i = 0; i < 60; i++) await page.keyboard.press('p');
		assert.equal(await position(), `1 / ${total}`);
		await page.keyboard.press('n');
		assert.equal(await position(), `2 / ${total}`);
		await page.click('#ylog');
		await page.waitForTimeout(400);
		await page.screenshot({ path: `${OUT}trigger.png` });
		for (let i = 0; i < 60; i++) await page.keyboard.press('n');
		assert.equal(await position(), `${total} / ${total}`);

		// Drag the handle at the axis upwards: only the radio is above 10 mA
		await page.click('#fit');
		await page.waitForTimeout(200);
		const box = await page.locator('#chart').boundingBox();
		const y = await page.evaluate(() => {
			const canvas = document.querySelector('#chart');
			const [r, g, b] = [255, 157, 66];
			const k = devicePixelRatio;
			const column = canvas.getContext('2d').getImageData(Math.round(45 * k), 0, 1, canvas.height).data;
			for (let i = 0; i < canvas.height; i++) if (column[i * 4] === r && column[i * 4 + 1] === g && column[i * 4 + 2] === b) return i / k + 6;
			return null;
		});
		assert.ok(y, 'no level handle');
		await page.mouse.move(box.x + 45, box.y + y);
		await page.mouse.down();
		await page.mouse.move(box.x + 45, box.y + y - 100, { steps: 6 });
		await page.mouse.up();
		await page.waitForTimeout(300);
		const count = async () => Number((await position()).split('/').at(-1));
		assert.ok((await count()) < total, await position());

		// Drag the place of the trigger point; the point and its line go along
		await page.click('.spans button:text-is("100 ms")');
		await page.keyboard.press('p');
		await page.keyboard.press('n'); // the only point may lie on either side
		await page.waitForTimeout(200);
		const orange = (f) => page.evaluate((fraction) => {
			const canvas = document.querySelector('#chart');
			const k = devicePixelRatio;
			const x = Math.round((62 + (canvas.clientWidth - 72) * fraction) * k);
			const { data } = canvas.getContext('2d').getImageData(x - 1, Math.round(canvas.height * 0.3), 3, Math.round(canvas.height * 0.4));
			let n = 0;
			for (let i = 0; i < data.length; i += 4) if (data[i] > 200 && data[i + 1] > 100 && data[i + 1] < 180 && data[i + 2] < 100) n++;
			return n;
		}, f);
		assert.ok((await orange(0.2)) > 30, 'no line at 20 %');
		const plotX = (f) => box.x + 62 + (box.width - 72) * f;
		const plotTop = (await page.locator('#chart').boundingBox()).y + 16;
		await page.mouse.move(plotX(0.2), plotTop + 8);
		await page.mouse.down();
		await page.mouse.move(plotX(0.6), plotTop + 8, { steps: 6 });
		await page.mouse.up();
		await page.waitForTimeout(200);
		assert.ok((await orange(0.6)) > 30, 'the line did not follow');
		assert.ok((await orange(0.2)) < 10);
		await page.screenshot({ path: `${OUT}trigger-position.png` });
		await page.mouse.move(plotX(0.6), plotTop + 8);
		await page.mouse.down();
		await page.mouse.move(plotX(0.2), plotTop + 8, { steps: 6 });
		await page.mouse.up();
		// The line stays at its point when the window moves
		await page.keyboard.press('ArrowLeft');
		await page.waitForTimeout(200);
		assert.ok((await orange(0.4)) > 30, 'the line is lost after scrolling');
		await page.click('#fit');

		// Both edges: the points of the rising and of the falling edges together
		const points = async (edge) => {
			await page.selectOption('[aria-label="Trigger edge"]', edge);
			await page.waitForTimeout(300);
			return Number((await position()).split('/').at(-1));
		};
		const [rising, falling, both] = [await points('rising'), await points('falling'), await points('both')];
		assert.ok(rising > 0 && falling > 0 && both === rising + falling, `${rising} + ${falling} = ${both}`);
		await page.screenshot({ path: `${OUT}trigger-both.png` });
		await points('rising');

		// Stop after one: a new recording ends by itself, showing the trigger
		await page.fill('[aria-label="Trigger level in milliampere"]', '1');
		await page.keyboard.press('Enter');
		await page.selectOption('[aria-label="What a trigger does while measuring"]', 'single');
		await page.click('#fileMenu');
		await page.click('.menu-item:has-text("New")');
		await page.click('.dialog button:text-is("Discard")');
		await page.click('#run');
		// The old recording also shows a first point, so wait for the new one
		await page.waitForFunction(() => document.querySelector('#runLabel').textContent === 'Stop');
		await page.waitForFunction(() => document.querySelector('#runLabel').textContent === 'Start' && /^1 \/ /.test(document.querySelector('.trigger-position').textContent), null, { timeout: 15000 });
		// Follow: the window stays on trigger points while data keeps coming
		await page.selectOption('[aria-label="What a trigger does while measuring"]', 'follow');
		await page.click('#run');
		await page.click('.spans button:text-is("1 s")');
		await page.waitForTimeout(2500);
		// It jumps when the trigger comes and then fills: the measured time in the
		// window starts near 0.2 s and grows to the full second.
		const seen = [];
		for (let i = 0; i < 40; i++) {
			const [, number, unit] = (await text(page, '#readWindow .tiles')).match(/Time\s+([\d.]+)\s+(m?s)/);
			seen.push(unit === 's' ? Number(number) : Number(number) / 1000);
			if (seen.at(-1) > 0.4 && seen.at(-1) < 0.7) await page.screenshot({ path: `${OUT}trigger-follow.png` });
			await page.waitForTimeout(60);
		}
		assert.ok(Math.min(...seen) < 0.5 && Math.max(...seen) > 0.95, seen.join(' '));
		// Never back within one window
		const falls = seen.filter((v, i) => i && v < seen[i - 1]);
		assert.ok((await orange(0.2)) > 30, 'no line while following');
		assert.ok(falls.length >= 1 && falls.length <= 4 && falls.every((v) => v < 0.55), seen.join(' '));
		assert.equal(await page.getAttribute('#live', 'aria-pressed'), 'true');
		await context.close();
	},

	async 'tablet and phone layouts'() {
		for (const [name, viewport] of Object.entries({ tablet: { width: 820, height: 1180 }, 'tablet-wide': { width: 1180, height: 820 }, phone: { width: 390, height: 844 }, 'phone-wide': { width: 844, height: 390 }, small: { width: 320, height: 640 } })) {
			const { context, page } = await open({ viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
			await page.click('#emptyDemo');
			await page.click('#trigger');
			await page.click('#measureMenu');
			await page.click('.menu-item:has-text("Periodic events")');
			await page.waitForTimeout(4500);
			assert.ok((await wide(page)) <= 0, `${name} is wider than the screen by ${await wide(page)}`);
			await page.screenshot({ path: `${OUT}${name}.png`, fullPage: name.startsWith('phone') });
			if (name === 'phone') {
				await page.click('#run');
				// Two fingers zoom in, touch and hold selects
				const box = await page.locator('#chart').boundingBox();
				const cdp = await context.newCDPSession(page);
				const y = box.y + 100;
				const touch = (type, ...xs) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: xs.map((x, id) => ({ x: box.x + x, y, id })) });
				const spanBefore = await text(page, '#readWindow .tile:nth-child(4)');
				await touch('touchStart', 170, 230);
				for (let i = 1; i <= 5; i++) await touch('touchMove', 170 - i * 15, 230 + i * 15);
				await touch('touchEnd');
				await page.waitForTimeout(300);
				assert.notEqual(await text(page, '#readWindow .tile:nth-child(4)'), spanBefore);
				await touch('touchStart', 120);
				await page.waitForTimeout(550);
				for (let i = 1; i <= 5; i++) await touch('touchMove', 120 + i * 25);
				await touch('touchEnd');
				await page.waitForSelector('#readSelection.active');
				await page.screenshot({ path: `${OUT}phone-selection.png` });
			}
			await context.close();
		}
	},

	async 'controls work while data is coming in'() {
		const { context, page } = await open();
		await page.click('#emptyDemo');
		await page.waitForTimeout(1500);
		// A real click takes a while; the chart is redrawn several times meanwhile
		const slowly = { delay: 150 };
		const span = (label) => `.spans button:text-is("${label}")`;
		const visible = () => page.evaluate(() => document.querySelector('#spans [aria-pressed="true"]')?.textContent);
		for (const label of ['100 ms', '10 min', '1 min', '1 s', '10 ms', '10 s']) {
			await page.click(span(label), slowly);
			await page.waitForTimeout(300);
			assert.equal(await visible(), label);
			assert.equal(await page.getAttribute('#live', 'aria-pressed'), 'true', `${label} ended live mode`);
			if (label === '100 ms') assert.match(await text(page, '#readWindow .tile:nth-child(4)'), /100\.0 ms/);
		}
		const box = await page.locator('#chart').boundingBox();
		await page.keyboard.down('Shift');
		await page.mouse.move(box.x + 75, box.y + 100);
		await page.mouse.down();
		await page.mouse.move(box.x + 200, box.y + 120, { steps: 5 });
		await page.mouse.up();
		await page.keyboard.up('Shift');
		await page.click('#measureMenu');
		await page.click('.menu-item:has-text("Above or below")');
		await page.waitForSelector('.panel button.link:visible');
		const reading = await text(page, '.panel button.link');
		await page.click('.panel button.link', slowly);
		await page.waitForTimeout(500);
		assert.notEqual(await text(page, '.panel button.link'), reading);
		await page.click('#readSelection button:text-is("Clear")', slowly);
		await page.waitForTimeout(300);
		assert.equal(await page.locator('#readSelection.active').count(), 0);
		assert.equal(await text(page, '#runLabel'), 'Stop');
		await context.close();
	},

	async 'first use: panels are open, closed ones stay closed'() {
		for (const [name, viewport] of [['desktop', { width: 1360, height: 820 }], ['tablet', { width: 820, height: 1180 }], ['phone', { width: 390, height: 844 }]]) {
			const { context, page } = await open({ viewport }, { firstUse: true });
			const titles = () => page.locator('.panel h3').allInnerTexts();
			await page.waitForTimeout(300);
			assert.deepEqual(await titles(), ['DC meter', 'Above or below base load', 'Histogram']);
			await page.screenshot({ path: `${OUT}first-${name}-empty.png` });
			await page.click('#emptyDemo');
			await page.waitForTimeout(3000);
			await page.screenshot({ path: `${OUT}first-${name}.png` });
			await page.click('[aria-label="Close DC meter"]');
			await page.reload();
			await page.waitForTimeout(500);
			assert.deepEqual(await titles(), ['Above or below base load', 'Histogram']);
			await context.close();
		}
	},

	async 'append: continues the recording, also after a reload'() {
		const { context, page } = await open();
		const seconds = async () => { await page.waitForTimeout(300); return parseFloat(await text(page, '#statusRight')); };
		const stopped = () => page.waitForFunction(() => document.querySelector('#runLabel').textContent === 'Start');
		await page.click('#emptyDemo');
		await page.waitForTimeout(2500);
		await page.click('#run');
		await stopped();
		const first = await seconds();
		await page.click('#run');
		await page.waitForTimeout(1500);
		assert.ok((await seconds()) > first + 1);
		await page.click('#run');
		await stopped();
		const second = await seconds();
		await page.click('#fit');
		await page.waitForTimeout(300);
		await page.screenshot({ path: `${OUT}appended.png` });
		// It is stored as one recording, and can be continued after a reload.
		// The voltage has changed meanwhile, and "stop after one" must not react
		// to trigger points of the first part.
		await page.click('#tool');
		await page.waitForTimeout(500);
		await page.reload();
		await page.waitForFunction(() => document.querySelector('#statusRight').textContent !== '');
		assert.equal(await seconds(), second);
		await page.click('#voltUp');
		assert.equal(await page.getAttribute('#tool', 'aria-pressed'), 'true'); // kept over the reload
		await page.click('#trigger');
		await page.selectOption('[aria-label="What a trigger does while measuring"]', 'single');
		await page.click('#connect');
		await page.click('.menu-item:has-text("Demo")');
		await page.waitForSelector('.dialog');
		await page.screenshot({ path: `${OUT}append-or-new.png` });
		await page.click('.dialog button:text-is("Append")');
		await page.waitForFunction(() => !document.querySelector('#run').disabled);
		await page.click('#run');
		await page.waitForFunction(() => document.querySelector('#runLabel').textContent === 'Stop');
		await stopped();
		await page.click('#fit');
		await page.waitForTimeout(300);
		await page.screenshot({ path: `${OUT}voltages.png` });
		assert.match(await text(page, '#readWindow .tiles'), /3\.00–3\.10 V/);
		assert.ok((await seconds()) > second + 0.5, `${await seconds()} after ${second}`);
		const events = await page.evaluate(async () => {
			const { RecordingStore } = await import('/src/core/storage.js');
			await new Promise((r) => setTimeout(r, 500));
			return (await new RecordingStore().restore()).events.filter((e) => e.type === 'append').map((e) => [e.index, e.label]);
		});
		assert.equal(events.length, 2);
		assert.ok(Math.abs(events[0][0] - first * 1e5) < 100); // the display is rounded
		assert.match(events[0][1], /3\.00 V$/);
		assert.match(events[1][1], /^appended \d\d:\d\d:\d\d \d\.\d\d V$/);
		await context.close();
	},

	async 'marks of the supply: at the start, off, on again with another voltage'() {
		const { context, page } = await open();
		await page.click('#emptyDemo');
		await page.waitForTimeout(800);
		await page.click('#output');
		await page.waitForTimeout(600);
		await page.click('#voltUp');
		await page.waitForTimeout(600);
		await page.click('#output');
		await page.waitForTimeout(600);
		await page.click('#run');
		await page.click('#fit');
		await page.waitForTimeout(600);
		await page.screenshot({ path: `${OUT}supply.png` });
		const events = await page.evaluate(async () => {
			const { RecordingStore } = await import('/src/core/storage.js');
			return (await new RecordingStore().restore()).events;
		});
		assert.deepEqual(events.map((e) => e.label), ['3.00 V', 'output off', '3.10 V']);
		assert.equal(events[0].index, 0);
		await context.close();
	},

	async 'new: empties the chart, also while measuring; demo and real data stay apart'() {
		const { context, page } = await open({}, { hardware: true });
		const seconds = async () => { await page.waitForTimeout(250); const t = await text(page, '#statusRight'); return t.includes('ms') ? parseFloat(t) / 1000 : parseFloat(t); };
		const choose = async (item) => { await page.click('#fileMenu'); await page.click(`.menu-item:has-text("${item}")`); };
		await page.click('#emptyDemo');
		await page.waitForTimeout(1500);
		await page.click('#fileMenu');
		assert.match(await page.locator('.menu-item').first().innerText(), /^New/);
		await page.screenshot({ path: `${OUT}file-menu.png` });
		await page.keyboard.press('Escape');
		const before = await seconds();
		await choose('New');
		await page.click('.dialog button:text-is("Cancel")');
		assert.ok((await seconds()) > before);
		await choose('New');
		await page.click('.dialog button:text-is("Discard")');
		assert.ok((await seconds()) < 1); // goes on from zero
		assert.equal(await text(page, '#runLabel'), 'Stop');
		await page.click('#run');
		await page.waitForTimeout(400);
		await choose('New');
		await page.click('.dialog button:text-is("Discard")');
		await page.waitForFunction(() => document.querySelector('#statusRight').textContent === '');
		assert.match(await text(page, '#emptyText'), /Press Start/);
		await page.waitForTimeout(300);
		await page.reload(); // nothing comes back
		await page.waitForTimeout(500);
		assert.equal(await text(page, '#statusRight'), '');
		// A real measurement, then the demo: must not be joined or lost
		await page.click('#emptyConnect');
		await page.waitForFunction(() => !document.querySelector('#run').disabled);
		await page.click('#run');
		await page.waitForTimeout(1200);
		await page.click('#run');
		await page.waitForTimeout(400);
		const real = await seconds();
		await page.click('#connect');
		await page.click('.menu-item:has-text("Demo")');
		await page.waitForSelector('.dialog:has-text("cannot be joined")');
		await page.click('.dialog button:text-is("Keep it open")');
		await page.waitForTimeout(500);
		await page.click('#run');
		await page.waitForSelector('.toast:has-text("cannot be joined")');
		assert.equal(await seconds(), real);
		await page.click('.toast button:has-text("New recording")');
		await page.click('.dialog button:text-is("Discard")');
		await page.waitForFunction(() => document.querySelector('#runLabel').textContent === 'Stop');
		assert.equal(await page.locator('#imprint').isVisible(), true);
		await page.click('#help');
		await page.waitForSelector('.dialog:has-text("Source code")');
		await context.close();
	},

	async 'CSV: everything, window or selection'() {
		const { context, page } = await open();
		await page.click('#emptyDemo');
		await page.waitForTimeout(1300);
		await page.click('#run');
		await page.click('#fit');
		await page.waitForTimeout(300);
		const save = async (choice) => {
			await page.click('#fileMenu');
			if (choice === 'Selection') await page.screenshot({ path: `${OUT}file-menu-short.png` });
			await page.click('.menu-item:has-text("CSV")');
			if (choice === 'Selection') await page.screenshot({ path: `${OUT}csv.png` });
			const [file] = await Promise.all([page.waitForEvent('download'), page.click(`.dialog button:text-is("${choice}")`)]);
			await file.saveAs(`${OUT}test.csv`);
			return readFileSync(`${OUT}test.csv`, 'utf8').split('\n').length;
		};
		const all = await save('Everything');
		assert.equal(await page.locator('.dialog button:text-is("Selection")').count(), 0);
		const box = await page.locator('#chart').boundingBox();
		await page.keyboard.down('Shift');
		await page.mouse.move(box.x + 300, box.y + 200);
		await page.mouse.down();
		await page.mouse.move(box.x + 500, box.y + 200, { steps: 4 });
		await page.mouse.up();
		await page.keyboard.up('Shift');
		const part = await save('Selection');
		assert.ok(part > 1000 && part < all / 4, `${part} of ${all}`);
		await page.click('.spans button:text-is("100 ms")');
		await page.waitForTimeout(200);
		const visible = await save('Window');
		assert.ok(Math.abs(visible - 10000) < 20, String(visible));
		await context.close();
	},

	async 'connect: asks to append or to start a new recording'() {
		const { context, page } = await open({}, { hardware: true });
		const length = () => text(page, '#statusRight');
		const connected = () => page.waitForFunction(() => document.querySelector('#connectLabel').textContent === 'PPK2');
		await page.click('#emptyConnect');
		await connected();
		assert.equal(await page.locator('.dialog').count(), 0); // nothing is open yet
		const record = async () => {
			await page.click('#run');
			await page.waitForTimeout(700);
			await page.click('#run');
			await page.waitForTimeout(500);
		};
		await record();
		const first = await length();
		// Plugged out and in again: reconnects by itself, and asks
		const replug = async () => {
			await page.evaluate(() => { window.__port.unplug(); });
			await page.waitForFunction(() => document.querySelector('#connectLabel').textContent === 'Connect');
			await page.evaluate(() => { window.__granted = [window.__port]; navigator.serial.dispatchEvent(new Event('connect')); });
			await connected();
			await page.waitForSelector('.dialog');
		};
		await replug();
		await page.click('.dialog button:text-is("Append")');
		assert.equal(await length(), first);
		await replug();
		const [file] = await Promise.all([page.waitForEvent('download'), page.click('.dialog button:text-is("Save, then new")')]);
		assert.match(file.suggestedFilename(), /\.nampio$/);
		await page.waitForFunction(() => document.querySelector('#statusRight').textContent === '');
		await record();
		await replug();
		assert.equal(await page.locator('.dialog .primary').innerText(), 'New');
		await page.click('.dialog .primary');
		await page.waitForFunction(() => document.querySelector('#statusRight').textContent === '');
		await context.close();
	},

	async 'markers: move, rename, delete'() {
		const { context, page } = await open();
		await page.click('#emptyDemo');
		await page.waitForTimeout(1500);
		await page.keyboard.press('m');
		await page.keyboard.press('m'); // counts as one
		await page.waitForTimeout(700);
		await page.keyboard.press('m');
		await page.waitForTimeout(500);
		await page.click('#run');
		await page.click('#fit');
		await page.waitForTimeout(300);
		const markers = async () => {
			await page.click('#fileMenu');
			const [file] = await Promise.all([page.waitForEvent('download'), page.click('.menu-item:has-text("Recording")')]);
			await file.saveAs(`${OUT}markers.nampio`);
			const { readZip } = await import('../../src/io/zip.js');
			const entries = await readZip(new Blob([readFileSync(`${OUT}markers.nampio`)]));
			const header = JSON.parse(new TextDecoder().decode(await entries.get('recording.json').bytes()));
			return { list: header.events.filter((e) => e.type === 'marker'), samples: header.samples };
		};
		const before = await markers();
		assert.deepEqual(before.list.map((e) => e.label), ['M1', 'M2']);
		// At rest the place is the end of the recording: only the first one counts
		for (let i = 0; i < 4; i++) await page.click('#marker');
		const more = await markers();
		assert.deepEqual(more.list.map((e) => e.label), ['M1', 'M2', 'M3']);
		await page.screenshot({ path: `${OUT}marker-end.png` });
		// Its flag is to the left, because there is no room to the right
		const canvas = await page.locator('#chart').boundingBox();
		await page.mouse.click(canvas.x + canvas.width - 20, canvas.y + 8);
		await page.click('.dialog button:has-text("Delete")');
		const box = await page.locator('#chart').boundingBox();
		const plot = box.width - 72;
		const x = (index) => box.x + 62 + (index / before.samples) * plot;
		const y = box.y + 8;
		await page.mouse.move(x(before.list[0].index) + 8, y);
		await page.mouse.down();
		await page.mouse.move(x(before.list[0].index) - 192, y, { steps: 6 });
		await page.mouse.up();
		await page.waitForTimeout(200);
		const moved = await markers();
		assert.ok(Math.abs(before.list[0].index - moved.list[0].index - (200 / plot) * before.samples) < before.samples / 200);
		assert.equal(moved.list[1].index, before.list[1].index);

		await page.mouse.click(x(moved.list[0].index) + 8, y);
		await page.fill('.dialog input', 'Radio on');
		await page.keyboard.press('Enter');
		await page.mouse.click(x(moved.list[1].index) + 8, y);
		await page.click('.dialog button:text-is("Delete")');
		await page.waitForTimeout(200);
		assert.deepEqual((await markers()).list.map((e) => e.label), ['Radio on']);
		await page.screenshot({ path: `${OUT}markers.png` });
		// The change is in the browser's copy, too
		await page.reload();
		await page.waitForFunction(() => document.querySelector('#statusRight').textContent !== '');
		assert.deepEqual((await markers()).list.map((e) => e.label), ['Radio on']);
		await context.close();
	},

	async 'DC meter: measures without a recording'() {
		const { context, page } = await open({}, { hardware: true });
		const sent = (opcode) => page.evaluate((o) => window.__sent.filter((c) => c[0] === o).length, opcode);
		const reading = () => text(page, '.panel .main .tile-value');
		await page.click('#measureMenu');
		await page.click('.menu-item:has-text("DC meter")');
		assert.match(await reading(), /–/);
		await page.click('#emptyConnect');
		await page.waitForFunction(() => /\d/.test(document.querySelector('.panel .main .tile-value').textContent));
		await page.click('#output');
		await page.waitForTimeout(2500);
		assert.match(await reading(), /[µm]A/);
		assert.match(await text(page, '#status'), /not recording/);
		assert.equal(await page.locator('#emptyConnect').isVisible(), false);
		assert.equal(await text(page, '#runLabel'), 'Start');
		assert.equal(await text(page, '#statusRight'), ''); // nothing was recorded
		await page.screenshot({ path: `${OUT}meter.png` });
		const tiles = await page.locator('.panel .tile').evaluateAll((nodes) => nodes.map((n) => ({ text: n.innerText.replace(/\s+/g, ' '), y: n.getBoundingClientRect().y })));
		const named = (name) => tiles.find((t) => t.text.startsWith(name));
		assert.equal(named('Voltage').text, 'Voltage 3.00 V');
		assert.equal(named('Min').y, named('Max').y); // side by side
		// Changing the mode works although the instrument is measuring
		await page.click('#modes button:has-text("Ampere")', { delay: 100 });
		await page.waitForSelector('#modes [data-mode="ampere"][aria-pressed="true"]');
		await page.waitForTimeout(600);
		assert.match(await reading(), /\d/);
		// Recording starts and ends without interrupting the meter
		const starts = await sent(0x06);
		await page.click('#run');
		await page.waitForTimeout(1200);
		await page.click('#run');
		await page.waitForFunction(() => document.querySelector('#runLabel').textContent === 'Start');
		assert.equal(await sent(0x06), starts);
		await page.waitForTimeout(300); // the status line follows a moment later
		const length = await text(page, '#statusRight');
		assert.ok(length && !length.includes('lost'));
		await page.waitForTimeout(500);
		assert.equal(await text(page, '#statusRight'), length);
		// Closing the meter stops the instrument
		const stops = await sent(0x07);
		await page.click('.panel header button');
		await page.waitForTimeout(300);
		assert.equal(await sent(0x07), stops + 1);
		assert.match(await text(page, '#status'), /ready/);
		await context.close();
	},

	async 'base load: peak and dip are outlined'() {
		const { context, page } = await open();
		// A recording with one peak and one dip, on a noisy base load
		const { Recording } = await import('../../src/core/recording.js');
		const { exportNampio } = await import('../../src/io/nampio.js');
		const recording = new Recording({ sampleRate: 10000, startTime: 0, voltage: 3 });
		const n = 60000;
		recording.append(Float32Array.from({ length: n }, (_, i) => 12e-3 + (i > 12000 && i < 20000 ? 9e-3 : i > 38000 && i < 48000 ? -7e-3 : 0) + 0.4e-3 * Math.sin(i * 1.3) * Math.sin(i * 0.017)), new Uint8Array(n));
		await page.setInputFiles('#filePicker', { name: 'pulses.nampio', mimeType: 'application/zip', buffer: Buffer.from(await (await exportNampio(recording)).arrayBuffer()) });
		await page.click('#measureMenu');
		await page.click('.menu-item:has-text("Above or below")');
		const box = await page.locator('#chart').boundingBox();
		const x = (index) => box.x + 62 + (index / n) * (box.width - 72);
		for (const [name, from, to, charge, mean] of [['Above', 6000, 27000, 7.2, 9], ['Below', 31000, 55000, 7, 7]]) {
			await page.keyboard.down('Shift');
			await page.mouse.move(x(from), box.y + 60);
			await page.mouse.down();
			await page.mouse.move(x(to), box.y + 60, { steps: 5 });
			await page.mouse.up();
			await page.keyboard.up('Shift');
			await page.waitForTimeout(400);
			assert.equal(await text(page, '.panel h3'), `${name} base load`);
			const shown = await text(page, '.panel .main .tile-value');
			assert.ok(shown.endsWith('mC') && Math.abs(parseFloat(shown) / charge - 1) < 0.01, shown);
			const second = page.locator('.panel .main').nth(1);
			assert.match(await second.innerText(), /Mean while active/);
			assert.ok(Math.abs(parseFloat(await second.locator('.tile-value').innerText()) / mean - 1) < 0.01);
			await page.screenshot({ path: `${OUT}pulse-${name.toLowerCase()}.png` });
			await page.click('.panel button:text-is("Read as step")');
			await page.waitForTimeout(200);
			await page.screenshot({ path: `${OUT}step-${name.toLowerCase()}.png` });
			await page.click('.panel button.link');
		}
		await context.close();
	},

	async 'base load: a pulse from sleep'() {
		const { context, page } = await open();
		const { Recording } = await import('../../src/core/recording.js');
		const { exportNampio } = await import('../../src/io/nampio.js');
		const recording = new Recording({ sampleRate: 10000, startTime: 0, voltage: 3 });
		const n = 60000;
		recording.append(Float32Array.from({ length: n }, (_, i) => 5e-6 + (i > 12000 && i < 24000 ? 9e-3 : i > 40000 && i < 41500 ? 6e-3 : 0)), new Uint8Array(n));
		recording.addEvent('voltage', '3.10 V', 30000).volt = 3.1;
		recording.addEvent('voltage', '3.20 V', 30400).volt = 3.2;
		recording.addEvent('voltage', '3.30 V', 30800).volt = 3.3;
		await page.setInputFiles('#filePicker', { name: 'p.nampio', mimeType: 'application/zip', buffer: Buffer.from(await (await exportNampio(recording)).arrayBuffer()) });
		await page.click('#measureMenu');
		await page.click('.menu-item:has-text("Above or below")');
		const box = await page.locator('#chart').boundingBox();
		const x = (index) => box.x + 62 + (index / n) * (box.width - 72);
		for (const [name, from, to] of [['wide', 6000, 27000], ['narrow', 35000, 50000]]) {
			await page.keyboard.down('Shift');
			await page.mouse.move(x(from), box.y + 60);
			await page.mouse.down();
			await page.mouse.move(x(to), box.y + 60, { steps: 5 });
			await page.mouse.up();
			await page.keyboard.up('Shift');
			if (name === 'narrow') await page.mouse.move(x(30400), box.y + 8);
			await page.waitForTimeout(400);
			await page.screenshot({ path: `${OUT}sleep-${name}.png` });
		}
		assert.match(await text(page, '#readWindow .tiles'), /3\.00–3\.30 V/);
		await context.close();
	},

	async 'histogram: selection, scales, pointing at a bar'() {
		const { context, page } = await open();
		const { Recording } = await import('../../src/core/recording.js');
		const { exportNampio } = await import('../../src/io/nampio.js');
		const recording = new Recording({ sampleRate: 10000, startTime: 0, voltage: 3 });
		const n = 60000;
		// First half: noise around 5 mA. Second half: sleep with short pulses.
		const noise = (i) => Math.sin(i * 1.3) + Math.sin(i * 0.71) + Math.sin(i * 2.17);
		recording.append(Float32Array.from({ length: n }, (_, i) => (i < n / 2 ? 5e-3 + 20e-6 * noise(i) : i % 5000 < 100 ? 12e-3 + 3e-4 * noise(i) : i % 5000 < 1500 ? 0 : 4e-6 + 3e-7 * noise(i))), new Uint8Array(n));
		await page.setInputFiles('#filePicker', { name: 'h.nampio', mimeType: 'application/zip', buffer: Buffer.from(await (await exportNampio(recording)).arrayBuffer()) });
		await page.click('#measureMenu');
		await page.click('.menu-item:has-text("Histogram")');
		const box = await page.locator('#chart').boundingBox();
		const x = (index) => box.x + 62 + (index / n) * (box.width - 72);
		const select = async (from, to) => {
			await page.keyboard.down('Shift');
			await page.mouse.move(x(from), box.y + 60);
			await page.mouse.down();
			await page.mouse.move(x(to), box.y + 60, { steps: 5 });
			await page.mouse.up();
			await page.keyboard.up('Shift');
			await page.waitForTimeout(400);
		};
		const button = (name) => page.locator(`.panel button:text-is("${name}")`);
		assert.match(await text(page, '.reading'), /window/);
		await select(2000, 28000);
		assert.match(await text(page, '.reading'), /selection/);
		assert.equal(await button('Log current').getAttribute('aria-pressed'), 'false');
		assert.match(await text(page, '.panel .tile-value'), /^(4\.99|5\.00)\d mA/);
		await page.screenshot({ path: `${OUT}histogram-noise.png` });
		const canvas = await page.locator('.histogram').boundingBox();
		await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + 100);
		await page.waitForTimeout(200);
		assert.match(await text(page, '.reading'), /^Bar [45]\.\d+ to [45]\.\d+ mA: [\d.]+ %, /);
		// A click sets a cursor; pointing elsewhere measures from there
		const at = (f) => [canvas.x + 44 + (canvas.width - 54) * f, canvas.y + 100];
		const settle = () => page.waitForTimeout(200);
		await page.mouse.click(...at(0.25));
		await page.mouse.move(...at(0.75));
		await settle();
		const between = Number((await text(page, '.reading')).match(/Between the cursors: ([\d.]+) %/)[1]);
		assert.ok(between > 60 && between < 95, String(between));
		await page.screenshot({ path: `${OUT}histogram-hover.png` });
		await page.mouse.move(5, 5);
		await settle();
		const fixed = async () => { await settle(); return (await text(page, '.reading')).match(/^Below ([\d.]+) mA: ([\d.]+) %/)?.slice(1).map(Number); };
		const first = await fixed();
		await page.mouse.move(...at(0.25));
		await page.mouse.down();
		await page.mouse.move(...at(0.5), { steps: 4 });
		await page.mouse.up();
		await page.mouse.move(5, 5);
		const second = await fixed();
		assert.ok(second[0] > first[0] && second[1] > first[1], `${first} ${second}`);
		// Larger, and full screen; the cursor stays at its current
		await page.click('.panel .enlarge');
		await settle();
		assert.ok((await page.locator('.histogram').boundingBox()).width > canvas.width * 1.6);
		assert.deepEqual(await fixed(), second);
		await page.screenshot({ path: `${OUT}histogram-large.png` });
		await page.click('[aria-label="Full screen Histogram"]');
		await page.waitForTimeout(700);
		assert.ok((await page.locator('.histogram').boundingBox()).height > 500);
		await page.screenshot({ path: `${OUT}histogram-full.png` });
		await page.click('[aria-label="Full screen Histogram"]');
		await page.waitForTimeout(500);
		await page.click('.panel .enlarge');
		await settle();
		await page.mouse.click(...at(0.5));
		await page.mouse.move(5, 5);
		assert.equal(await fixed(), undefined);
		await select(31000, 59000);
		assert.equal(await button('Log current').getAttribute('aria-pressed'), 'true');
		await button('Log time').click();
		await page.mouse.move(canvas.x + 50, canvas.y + 100);
		await page.waitForTimeout(200);
		assert.match(await text(page, '.reading'), /^Bar ≤ 100 nA: 2\d\.\d %/);
		await page.selectOption('[aria-label="Number of bars"]', '50');
		await page.waitForTimeout(200);
		await page.screenshot({ path: `${OUT}histogram-sleep.png` });
		await button('Log current').click();
		assert.equal(await button('Log current').getAttribute('aria-pressed'), 'false');
		await context.close();
	},

	async 'periodic events: drag the threshold; middle button scrolls'() {
		const { context, page } = await open();
		await page.click('#emptyDemo');
		await page.click('#measureMenu');
		await page.click('.menu-item:has-text("Periodic events")');
		await page.waitForFunction(() => /^[5-9]\.\d+ s/.test(document.querySelector('#statusRight').textContent));
		const box = await page.locator('#chart').boundingBox();
		// Find the pink handle at the right edge of the plot
		const handleY = () => page.evaluate(() => {
			const canvas = document.querySelector('#chart');
			const k = devicePixelRatio;
			const column = canvas.getContext('2d').getImageData(Math.round((canvas.clientWidth - 13) * k), 0, 1, canvas.height).data;
			for (let i = 0; i < canvas.height; i++) if (column[i * 4] === 255 && column[i * 4 + 1] === 143 && column[i * 4 + 2] === 163) return i / k + 6;
			return null;
		});
		const threshold = () => page.inputValue('[aria-label="Threshold in milliampere"]');
		assert.equal(await threshold(), '');
		// While data is coming in: the panel replaces its overlay during the drag
		let y = await handleY();
		assert.ok(y, 'no handle');
		await page.mouse.move(box.x + box.width - 16, box.y + y);
		await page.mouse.down();
		for (let i = 1; i <= 10; i++) {
			await page.mouse.move(box.x + box.width - 16, box.y + y - i * 12);
			await page.waitForTimeout(80);
		}
		await page.mouse.up();
		assert.ok(Number(await threshold()) > 10, await threshold());
		assert.ok(Math.abs((await handleY()) - (y - 120)) < 4, 'the handle did not follow the pointer');
		assert.equal(await page.getAttribute('#live', 'aria-pressed'), 'true');
		await page.click('#run');
		await page.waitForTimeout(300);
		await page.screenshot({ path: `${OUT}threshold.png` });
		await page.click('.panel button:text-is("Auto")');
		assert.equal(await threshold(), '');

		// Select mode: the left button selects, the middle button scrolls
		await page.click('.spans button:text-is("1 s")');
		await page.click('#tool');
		const drag = async (button, dx) => {
			await page.mouse.move(box.x + 500, box.y + 200);
			await page.mouse.down({ button });
			await page.mouse.move(box.x + 500 + dx, box.y + 200, { steps: 5 });
			await page.mouse.up({ button });
			await page.waitForTimeout(300);
		};
		await drag('left', 150);
		const selected = await text(page, '#readSelection .tiles');
		assert.match(selected, /\d/);
		const windowBefore = await text(page, '#readWindow .tiles');
		await drag('middle', 250);
		assert.notEqual(await text(page, '#readWindow .tiles'), windowBefore);
		assert.equal(await text(page, '#readSelection .tiles'), selected);
		// A mere click with the middle button keeps the selection
		await page.mouse.click(box.x + 900, box.y + 200, { button: 'middle' });
		assert.equal(await page.locator('#readSelection.active').count(), 1);
		await context.close();
	},

	async 'current axis: wheel, drag, two fingers, back to automatic'() {
		for (const log of [false, true]) {
			const { context, page } = await open({ hasTouch: true });
			await page.click('#emptyDemo');
			await page.waitForFunction(() => /^[5-9]\.\d+ s/.test(document.querySelector('#statusRight').textContent));
			await page.click('#run');
			await page.click('#fit');
			if (log) await page.click('#ylog');
			await page.waitForTimeout(300);
			const box = await page.locator('#chart').boundingBox();
			const locked = async () => { await page.waitForTimeout(150); return (await page.getAttribute('#ylock', 'aria-pressed')) === 'true'; };
			const image = () => page.evaluate(() => document.querySelector('#chart').toDataURL());
			const windowText = () => text(page, '#readWindow .tiles');
			const time = await windowText();
			const middle = box.y + box.height / 2;
			await page.mouse.move(5, 5);
			await page.waitForTimeout(150);
			const automatic = await image();

			await page.mouse.move(box.x + 30, middle);
			await page.mouse.wheel(0, 120); // out of the automatic range: nothing happens
			assert.equal(await locked(), false);
			for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -120);
			assert.equal(await locked(), true);
			await page.screenshot({ path: `${OUT}axis-zoomed${log ? '-log' : ''}.png` });
			const drag = async (dy) => {
				await page.mouse.move(box.x + 30, middle);
				await page.mouse.down();
				await page.mouse.move(box.x + 30, middle + dy, { steps: 5 });
				await page.mouse.up();
			};
			const before = await image();
			await drag(-60);
			assert.equal(await locked(), true);
			assert.notEqual(await image(), before);
			for (let i = 0; i < 9; i++) await page.mouse.wheel(0, 120);
			assert.equal(await locked(), false);
			await drag(80); // the automatic range has no room to move
			assert.equal(await locked(), false);
			await page.mouse.move(5, 5);
			await page.waitForTimeout(200);
			assert.equal(await image(), automatic);

			// Two fingers on the axis
			const cdp = await context.newCDPSession(page);
			const fingers = async (a, b) => {
				const at = (d) => [{ x: box.x + 25, y: middle - d, id: 0 }, { x: box.x + 45, y: middle + d, id: 1 }];
				await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(a) });
				for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(a + ((b - a) * i) / 6) });
				await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
			};
			await fingers(40, 160);
			assert.equal(await locked(), true);
			await fingers(160, 20);
			assert.equal(await locked(), false);
			await fingers(40, 160);
			await page.mouse.dblclick(box.x + 30, middle);
			assert.equal(await locked(), false);
			assert.equal(await windowText(), time); // the time axis has not moved
			await context.close();
		}
	},

	async 'logarithmic axis: zero gets its own strip'() {
		const { context, page } = await open();
		await page.click('#emptyDemo');
		await page.waitForTimeout(2000);
		await page.click('#output'); // the simulated target now draws nothing
		await page.waitForTimeout(2000);
		await page.click('#run');
		await page.click('#fit');
		await page.click('#ylog');
		await page.waitForTimeout(400);
		await page.screenshot({ path: `${OUT}log-zero.png` });
		// Zooming the axis out must not open space below the floor
		const box = await page.locator('#chart').boundingBox();
		await page.mouse.move(box.x + 400, box.y + 150);
		await page.keyboard.down('Alt');
		for (let i = 0; i < 12; i++) await page.mouse.wheel(0, 120);
		await page.keyboard.up('Alt');
		await page.waitForTimeout(300);
		await page.screenshot({ path: `${OUT}log-zoomed.png` });
		await context.close();
	},

	async 'published site: works offline, updates only on request'() {
		const build = (id) => execFileSync(process.execPath, ['scripts/build-site.mjs', id]);
		build('one');
		const site = spawn(process.execPath, ['scripts/serve.mjs', String(PORT + 1), '_site'], { stdio: ['ignore', 'pipe', 'inherit'] });
		await new Promise((resolve) => site.stdout.once('data', resolve));
		const context = await browser.newContext();
		const page = await context.newPage();
		page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
		const buildId = () => page.evaluate(async () => (await import('./src/version.js')).BUILD_ID);
		try {
			await page.goto(`http://localhost:${PORT + 1}/`);
			await page.evaluate(() => navigator.serviceWorker.ready);
			await context.setOffline(true);
			await page.reload();
			await page.click('#emptyDemo');
			await page.waitForFunction(() => document.querySelector('#statusRight').textContent !== '');
			await context.setOffline(false);
			build('two');
			await page.reload();
			await page.waitForSelector('.toast:has-text("new version")');
			assert.equal(await buildId(), 'one');
			await Promise.all([page.waitForNavigation(), page.click('.toast button:has-text("Switch")')]);
			assert.equal(await buildId(), 'two');
		} finally {
			await context.close();
			site.kill();
		}
	},

	async 'full screen shows the chart only'() {
		const { context, page } = await open();
		await page.click('#emptyDemo');
		await page.waitForTimeout(2500);
		await page.click('#fullscreen');
		await page.waitForTimeout(700);
		await page.screenshot({ path: `${OUT}fullscreen.png` });
		assert.equal(await page.locator('.controls').isVisible() && await page.evaluate(() => !document.fullscreenElement), false);
		await context.close();
	},
};

let failed = 0;
const only = process.argv[2];
for (const [name, step] of Object.entries(steps)) {
	if (only && !name.includes(only)) continue;
	try {
		await step();
		if (problems.length) throw new Error(problems.splice(0).join('\n'));
		console.log(`ok   ${name}`);
	} catch (error) {
		failed++;
		problems.length = 0;
		console.log(`FAIL ${name}\n     ${error.stack.split('\n').slice(0, 6).join('\n     ')}`);
	}
}
await browser.close();
server.kill();
process.exit(failed ? 1 : 0);
