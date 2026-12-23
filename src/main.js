// Application: connects device, recording, storage, chart and panels.
import { Decimator, Recording } from './core/recording.js';
import { RecordingStore } from './core/storage.js';
import { Settings } from './core/settings.js';
import { bytes, chargeParts, duration, durationParts, si, siParts } from './core/format.js';
import { DEVICE_TYPES, deviceType } from './devices/registry.js';
import { estimateCsvSize, exportCsv } from './io/csv.js';
import { IMPORT_ACCEPT, download, exportNampio, exportPpk2, fileName, importFile } from './io/files.js';
import { MEASUREMENTS, energyTile, tile } from './measure/registry.js';
import { Chart } from './ui/chart.js';
import { aboutDialog, calibrationDialog, firmwareDialog } from './ui/dialogs.js';
import { $, attachMenu, dialog, el, menuItem, menuTitle, toast } from './ui/dom.js';
import { TriggerBar } from './ui/trigger-bar.js';
import { watchForUpdates } from './ui/updates.js';

const SPANS = [[0.01, '10 ms'], [0.1, '100 ms'], [1, '1 s'], [10, '10 s'], [60, '1 min'], [600, '10 min']];
const RATES = [100000, 50000, 20000, 10000, 5000, 1000, 100];
const VOLTAGE_LIMITS = [1.8, 3.3, 3.6, 4.2, 5];
const VOLTAGE_STEP = 0.1;
// Five bytes per sample plus summaries; small devices get a smaller limit.
const MAX_SAMPLES = (navigator.deviceMemory ?? 8) <= 4 ? 40e6 : 100e6;
const LARGE_CSV = 200e6;

const settings = new Settings();
const chart = new Chart($('#chart'), $('#minimap'));
const store = new RecordingStore((error) =>
	toast(`The recording can no longer be backed up in the browser (${error.message}). Save it as a file when you are done.`, { level: 'warning' }));

let device = null;
let recording = null;
let decimator = null;
let saved = true; // the recording exists as a file, or there is nothing to lose
let connecting = false;
let measuring = false; // a recording is in progress; the instrument may also run without
let switching = false; // sampling is being started or stopped
let wakeLock = null;
const trigger = new TriggerBar(settings, chart, () => {
	stop();
	toast('Triggered, the measurement was stopped.');
});
const panels = new Map(); // id -> { node, instance }

// ---- device ------------------------------------------------------------

async function connect(type) {
	if (connecting) return;
	connecting = true;
	renderDevice();
	try {
		const next = await type.connect(); // first, it needs the user gesture
		await disconnect();
		await openDevice(next);
		if (next.info.simulated) {
			await next.setPower(true);
		}
		connecting = false;
		renderDevice();
		await askAppendOrNew();
		if (device === next && next.info.simulated && !recording) await start();
	} catch (error) {
		// Closing the browser's chooser is not an error.
		if (error.name !== 'NotFoundError') toast(error.message, { level: 'error' });
	} finally {
		connecting = false;
		renderDevice();
	}
}

/** Use an instrument that was permitted before, without asking. */
async function reconnectKnown() {
	if (!settings.get('autoConnect')) return;
	connecting = true;
	renderDevice();
	outer: for (const type of DEVICE_TYPES) {
		for (const candidate of (await type.known?.().catch(() => [])) ?? []) {
			try {
				await openDevice(candidate);
				break outer;
			} catch {
				// Not plugged in, in use, or the silent second port: try the next one.
			}
		}
	}
	connecting = false;
	renderDevice();
	if (device) askAppendOrNew(); // nobody has to wait for the answer
}

/** A recording is open and an instrument was connected: what will Start do? */
async function askAppendOrNew() {
	if (!device || measuring || !recording?.length) return;
	// Start replaces simulated data anyway when the instrument is real.
	if (recording.meta.device?.simulated && !device.info.simulated) return;
	const shown = recording;
	const problem = appendProblem();
	const answer = await dialog(
		problem ? 'Start a new recording?' : 'Append or start a new recording?',
		[
			el('p', {}, `The open recording is ${duration(shown.duration)} long${saved ? '' : ' and has not been saved as a file'}.`),
			problem ? el('p', { class: 'note' }, problem) : null,
		],
		[
			{ label: problem ? 'Keep it open' : 'Append', value: null },
			saved ? null : { label: 'Save, then new', value: 'save' },
			{ label: 'New', value: 'new', primary: true },
		].filter(Boolean),
	);
	if (!answer || recording !== shown || measuring) return;
	if (answer === 'save') await saveNative();
	if (answer === 'new' || saved) clearRecording(); // stays open if saving has failed
}

async function openDevice(next) {
	next.on('samples', (samples) => receive(next, samples));
	next.on('state', ({ power }) => {
		if (next !== device) return;
		// An unplugged instrument reports "off", so this is only kept when the
		// connection was closed on purpose or the page was left.
		if (!next.info.simulated && power !== null) settings.set('outputLeftOn', power);
		// The driver gave up because no more data arrived.
		if (measuring && !switching && !next.state.sampling) finishRecording();
		renderDevice();
	});
	next.on('notice', ({ level, text }) => toast(text, { level }));
	next.on('closed', ({ reason }) => {
		if (next !== device) return;
		device = null;
		resetLivePanels();
		if (reason) {
			toast(measuring ? `${reason} The recording up to now is kept.` : reason, { level: 'error' });
			if (measuring) finishRecording();
		}
		renderDevice();
	});
	await next.open();
	device = next;
	next.setSpikeFilter(settings.get('spikeFilter'));
	const volt = Math.min(settings.get('voltage'), settings.get('voltageLimit'));
	const unchanged = next.state.mode === settings.get('mode') && Math.abs(next.state.voltage - volt) < 0.0005;
	if (!next.info.simulated && settings.get('outputLeftOn') && unchanged) {
		// The target may still be running and must not be interrupted. The
		// instrument cannot tell, and it may have been unplugged meanwhile, so
		// the state stays unknown and nothing is switched on by itself.
		await next.setVoltage(volt);
	} else {
		// The target on the table may be a different one than last time, so the
		// output starts switched off (setMode does that).
		await next.setVoltage(volt);
		await next.setMode(settings.get('mode'));
	}
	next.queryFirmware({ interactive: false }).catch(() => {});
	resetLivePanels();
	await syncSampling();
	if (next.info.calibrationWarnings?.length) {
		toast('Some calibration values of this instrument look unusual.', { level: 'warning', action: { label: 'Show', run: () => calibrationDialog(next) } });
	}
}

async function disconnect() {
	if (!device) return;
	const old = device;
	if (measuring) await stop();
	await old.close();
}

/** Run a device command and report failure instead of losing it. */
async function command(action) {
	if (!device) return;
	try {
		await action(device);
	} catch (error) {
		toast(error.message, { level: 'error' });
	}
	renderDevice();
}

/** Mark in the recording what the target gets from here on. Off counts as 0 V. */
function markSupply(type, prefix = '') {
	const { power, voltage } = device.state;
	const text = power ? `${voltage.toFixed(2)} V` : power === false ? 'output off' : `output unknown, ${voltage.toFixed(2)} V`;
	recording.addEvent(type, prefix + text).volt = power === false ? 0 : voltage;
}

async function setVoltage(value) {
	const range = device?.capabilities.voltage ?? { min: 0.8, max: 5 };
	const limit = Math.min(range.max, settings.get('voltageLimit'));
	const box = $('#voltageBox');
	if (!Number.isFinite(value) || value < range.min - 1e-9 || value > limit + 1e-9) {
		box.classList.add('invalid');
		setTimeout(() => box.classList.remove('invalid'), 1200);
		if (value > limit) toast(`The voltage limit is ${limit.toFixed(1)} V. You can change it in Setup.`, { level: 'warning' });
		renderDevice();
		return;
	}
	const volt = Math.round(value * 100) / 100;
	settings.set('voltage', volt);
	await command((d) => d.setVoltage(volt));
	// If the command has failed, the instrument still has the old voltage.
	// While the output is off, the target does not notice a new voltage.
	if (measuring && device?.state.voltage === volt && device.state.power !== false && recording.lastVoltage !== volt) markSupply('voltage');
	renderDevice();
}

async function setOutput(on) {
	await command((d) => d.setPower(on));
	if (measuring && device?.state.power === on) markSupply('output');
}

async function setMode(mode) {
	if (measuring) return;
	settings.set('mode', mode);
	await command(async (d) => {
		// A live panel may keep the instrument measuring.
		if (d.state.sampling) await d.stop();
		await d.setMode(mode);
	});
	resetLivePanels();
	await syncSampling();
	renderDevice();
}

async function toggleOutput() {
	if (device.state.power !== null) return setOutput(!device.state.power);
	const answer = await dialog(
		'Is the output still on?',
		el('p', {}, `It was on when you left, but the instrument cannot tell whether it still is. If it was unplugged meanwhile, it is off. The voltage is ${device.state.voltage.toFixed(2)} V.`),
		[{ label: 'Cancel', value: null }, { label: 'Switch off', value: 'off' }, { label: 'Switch on', value: 'on', primary: true }],
	);
	if (answer && device) await setOutput(answer === 'on');
}

// ---- recording -----------------------------------------------------------

/** Why the present recording cannot be continued with this instrument, or null. */
function appendProblem() {
	const factor = device.capabilities.sampleRate / recording.sampleRate;
	if (!!recording.meta.device?.simulated !== !!device.info.simulated) return 'Simulated and real measurements cannot be joined.';
	if (factor < 1 - 1e-9 || Math.abs(factor - Math.round(factor)) > 1e-6) return 'The instrument cannot measure at the sample rate of this recording.';
	if (recording.length >= MAX_SAMPLES) return 'It has the maximum length, so nothing can be appended.';
	return null;
}

/** Ask before a recording that exists nowhere else gets lost. */
async function mayDiscard() {
	if (!recording?.length || saved || !settings.get('confirmReplace')) return true;
	return dialog(
		'Discard the current recording?',
		el('p', {}, `It is ${duration(recording.duration)} long and has not been saved as a file.`),
		[{ label: 'Cancel', value: false }, { label: 'Discard', value: true, primary: true }],
	);
}

/** Empty the chart. A running measurement goes on and starts again at zero. */
async function startOver() {
	if (!(await mayDiscard())) return;
	if (measuring) newRecording();
	else clearRecording();
	renderAll();
}

function clearRecording() {
	recording = null;
	saved = true;
	store.clear();
	chart.setRecording(null, settings.get('span') * settings.get('sampleRate'));
	trigger.setRecording(null);
	chart.setFollow(true);
	renderAll();
}

/** Continue the present recording with its own sample rate. */
function appendToRecording() {
	const { mode } = device.state;
	const { meta } = recording;
	decimator = new Decimator(Math.round(device.capabilities.sampleRate / recording.sampleRate));
	const changes = [];
	if (meta.mode && meta.mode !== mode) changes.push(mode);
	meta.mode = mode;
	markSupply('append', `${['appended', new Date().toLocaleTimeString('en-GB'), ...changes].join(' ')} `);
	saved = false;
	store.resume(recording);
	trigger.arm();
	chart.setFollow(true);
	chart.setSpan(settings.get('span') * recording.sampleRate);
}

async function start() {
	if (!device || measuring || switching) return;
	// Simulated data are only for looking around, so a real measurement replaces them.
	const append = recording?.length && !(recording.meta.device?.simulated && !device.info.simulated);
	const problem = append ? appendProblem() : null;
	if (problem) {
		toast(problem, { level: 'warning', action: { label: 'New recording', run: async () => { await startOver(); if (!recording) await start(); } } });
		return;
	}
	if (append) appendToRecording();
	else newRecording();
	const mode = device.capabilities.modes.find((m) => m.id === device.state.mode);
	if (mode?.sourcesPower && device.state.power === false) toast('The output is off, so the target gets no power.', { level: 'warning', action: { label: 'Switch on', run: () => setOutput(true) } });
	measuring = true;
	await syncSampling();
	if (!device?.state.sampling) measuring = false; // it could not be started
	wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
	renderAll();
}

function newRecording() {
	const native = device.capabilities.sampleRate;
	const rate = Math.min(native, settings.get('sampleRate'));
	decimator = new Decimator(Math.max(1, Math.round(native / rate)));
	recording = new Recording({
		sampleRate: native / decimator.factor,
		startTime: Date.now(),
		voltage: device.state.voltage,
		mode: device.state.mode,
		device: { name: device.info.name, simulated: device.info.simulated, firmware: device.info.firmware?.version ?? null },
		calibration: device.info.calibration ?? null,
	});
	markSupply('output'); // at the start
	saved = false;
	store.attach(recording);
	chart.setRecording(recording, settings.get('span') * recording.sampleRate);
	trigger.setRecording(recording);
	chart.setFollow(true);
}

async function stop() {
	if (!measuring || switching) return;
	if (!liveWanted()) {
		// Stop the instrument first, so that the samples in flight are recorded.
		switching = true;
		await command((d) => d.stop());
		switching = false;
	}
	await finishRecording();
}

const liveWanted = () => [...panels.values()].some((panel) => panel.live);

/** The instrument measures while recording, and while a live panel is open. */
async function syncSampling() {
	if (switching) return; // the running call notices the change
	switching = true;
	for (;;) {
		const wanted = measuring || liveWanted();
		if (!device || device.state.sampling === wanted) break;
		await command((d) => (wanted ? d.start() : d.stop()));
		if (device?.state.sampling !== wanted) break; // failed, already reported
	}
	switching = false;
}

function resetLivePanels() {
	for (const { instance } of panels.values()) instance.reset?.();
}

async function finishRecording() {
	measuring = false;
	wakeLock?.release().catch(() => {});
	wakeLock = null;
	renderAll();
	await store.finish();
}

function receive(source, samples) {
	if (source !== device) return;
	for (const { instance } of panels.values()) instance.samples?.(samples.current, device.capabilities.sampleRate);
	if (!measuring) return;
	const { current, logic } = decimator.push(samples.current, samples.logic);
	if (!current.length) return;
	const room = MAX_SAMPLES - recording.length;
	recording.append(current.subarray(0, room), logic.subarray(0, room));
	trigger.advance();
	chart.advance();
	scheduleReadouts();
	if (recording.length >= MAX_SAMPLES && !switching) {
		stop();
		toast('The recording has reached its maximum length and was stopped. A lower sample rate allows longer recordings.', { level: 'warning' });
	}
}

function show(next, { asSaved }) {
	recording = next;
	saved = asSaved;
	chart.setRecording(recording, recording.length);
	trigger.setRecording(recording);
	chart.setFollow(false);
	chart.fit();
	renderAll();
}

async function saveNative() {
	await exporting(async () => {
		download(await exportNampio(recording), fileName(recording, 'nampio'));
		saved = true;
	});
}

async function exporting(job) {
	const done = toast('Writing the file …', { action: { label: 'Hide', run() {}, sticky: true } });
	try {
		await job();
	} catch (error) {
		toast(`Saving failed: ${error.message}`, { level: 'error' });
	} finally {
		done();
	}
}

async function chooseCsv() {
	const { view, selection } = chart;
	const ranges = [
		{ label: 'Everything', from: 0, to: recording.length },
		{ label: 'Window', from: Math.max(0, Math.floor(view.from)), to: Math.min(recording.length, Math.ceil(view.to)) },
		selection ? { label: 'Selection', ...selection } : null,
	].filter(Boolean);
	const range = await dialog(
		'What to save as CSV?',
		el('dl', {}, ranges.flatMap(({ label, from, to }) => [
			el('dt', {}, label),
			el('dd', {}, `${duration((to - from) / recording.sampleRate)}, about ${bytes(estimateCsvSize(to - from))}`),
		])),
		[{ label: 'Cancel', value: null }, ...ranges.map((r) => ({ label: r.label, value: r, primary: r === ranges.at(selection ? -1 : 0) }))],
	);
	if (range) await saveCsv(range);
}

async function saveCsv(range) {
	const { from, to } = range;
	const size = estimateCsvSize(to - from);
	if (size > LARGE_CSV) {
		const go = await dialog('Write a very large CSV file?', el('p', {}, `About ${bytes(size)}. Many programs cannot open that. Select a shorter range or record at a lower sample rate.`), [{ label: 'Cancel', value: false }, { label: 'Write it', value: true, primary: true }]);
		if (!go) return;
	}
	await exporting(async () => download(exportCsv(recording, { from, to }), fileName(recording, 'csv')));
}

async function loadFile(file) {
	if (!file) return;
	if (measuring) return toast('Stop the measurement before opening a file.', { level: 'warning' });
	if (!(await mayDiscard())) return;
	const done = toast(`Opening ${file.name} …`, { action: { label: 'Hide', run() {}, sticky: true } });
	try {
		const next = await importFile(file);
		if (!next.length) throw new Error('The recording is empty.');
		store.attach(next);
		show(next, { asSaved: true });
		await store.finish();
	} catch (error) {
		toast(`${file.name} could not be opened. ${error.message}`, { level: 'error' });
	} finally {
		done();
	}
}

function savePicture() {
	const source = $('#chart');
	const canvas = el('canvas');
	canvas.width = source.width;
	canvas.height = source.height;
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = getComputedStyle(source).getPropertyValue('--screen');
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.drawImage(source, 0, 0);
	canvas.toBlob((blob) => blob && download(blob, fileName(recording, 'png')));
}

// ---- read-outs and panels --------------------------------------------------

let readoutTimer = null;
let panelsDue = 0;

function scheduleReadouts() {
	readoutTimer ??= setTimeout(() => {
		readoutTimer = null;
		renderReadouts();
		// Analysing is more work than averaging, so it runs less often while live.
		const now = performance.now();
		if (!measuring || now > panelsDue) {
			renderPanels();
			panelsDue = performance.now() + Math.max(400, (performance.now() - now) * 8);
		}
	}, 80);
}

function statTiles(range) {
	const s = recording && range ? recording.stats(range.from, range.to) : null;
	const inAh = settings.get('chargeInAh');
	return [
		tile('Average', siParts(s?.mean, 'A'), { main: true }),
		tile('Max', siParts(s?.max, 'A')),
		tile('Min', siParts(s?.min, 'A')),
		tile('Time', durationParts(s ? s.seconds : NaN)),
		tile('Charge', chargeParts(s?.charge, inAh)),
		s ? energyTile('Energy', recording.energy(range.from, range.to)) : null,
	].filter(Boolean);
}

function renderReadouts() {
	$('#readWindow .tiles').replaceChildren(...statTiles(chart.view));
	const active = !!chart.selection;
	const selection = $('#readSelection');
	selection.classList.toggle('active', active);
	for (const button of selection.querySelectorAll('button')) button.hidden = !active;
	$('.note', selection).hidden = active;
	$('.tiles', selection).replaceChildren(...(active ? statTiles(chart.selection) : []));
	const lost = recording?.length ? recording.stats(0, recording.length).lost : 0;
	$('#statusRight').textContent = recording?.length
		? `${duration(recording.duration)} · ${siParts(recording.sampleRate, 'S/s', 3).number} ${siParts(recording.sampleRate, 'S/s').unit}${lost ? ` · ${lost} lost` : ''}`
		: '';
}

/** Update all panels, or only the one with this id. */
function renderPanels(only) {
	const overlays = [];
	for (const { node, instance, live } of panels.values()) {
		if (live) continue;
		$('.waiting', node).hidden = !!recording?.length;
		instance.body.hidden = !recording?.length;
	}
	if (recording?.length) {
		const range = chart.selection ?? { from: Math.max(0, chart.view.from), to: Math.min(recording.length, chart.view.to) };
		const ctx = {
			recording, from: range.from, to: range.to,
			source: chart.selection ? 'selection' : 'window',
			chargeInAh: settings.get('chargeInAh'),
		};
		for (const [id, panel] of panels) {
			if (!only || only === id) panel.overlays = panel.instance.update?.(ctx) ?? [];
			overlays.push(...panel.overlays);
		}
	}
	if (overlays.length || chart.overlays.length) {
		chart.overlays = overlays;
		chart.redraw();
	}
}

function togglePanel(id, open = !panels.has(id)) {
	if (open && !panels.has(id)) {
		const type = MEASUREMENTS.find((m) => m.id === id);
		if (!type) return;
		const heading = el('h3', {}, type.title);
		const instance = type.create({ refresh: () => renderPanels(id), supply: () => device?.state ?? null, setTitle: (text) => { heading.textContent = text; } });
		const node = el('section', { class: 'panel' },
			el('header', {}, heading,
				type.large ? el('button', { type: 'button', class: 'enlarge', title: 'Larger', 'aria-label': `Enlarge ${type.title}`, 'aria-pressed': 'false', onclick: (e) => {
					pressed(e.currentTarget, node.classList.toggle('large'));
				} }, '⤢') : null,
				type.large ? el('button', { type: 'button', title: 'Full screen', 'aria-label': `Full screen ${type.title}`, onclick: () => toggleFullscreen(node) }, '⛶') : null,
				el('button', { type: 'button', 'aria-label': `Close ${type.title}`, onclick: () => {
					if (document.fullscreenElement === node) document.exitFullscreen();
					togglePanel(id, false);
				} }, '×')),
			type.live ? null : el('p', { class: 'note waiting' }, 'Waiting for data.'), instance.body);
		panels.set(id, { node, instance, live: !!type.live, overlays: [] });
		if (type.live) $('#panels').prepend(node);
		else $('#panels').append(node);
	} else if (!open && panels.has(id)) {
		panels.get(id).node.remove();
		panels.delete(id);
	}
	$('#panels').hidden = panels.size === 0;
	settings.set('panels', [...panels.keys()]);
	renderPanels();
	syncSampling();
}

// ---- rendering ---------------------------------------------------------------
//
// These functions run many times per second while measuring. They must update
// buttons and inputs in place and never recreate them: an element that is
// replaced between pressing and releasing the pointer gets no click.

function pressed(node, on) { node.setAttribute('aria-pressed', String(!!on)); }

function renderDevice() {
	const state = device?.state;
	const capabilities = device?.capabilities;
	$('#connectLabel').textContent = connecting ? 'Connecting …' : (device?.info.name ?? 'Connect');
	$('#lampLink').className = `lamp${connecting ? ' busy' : device ? ' on' : ''}`;

	const firmware = $('#firmware');
	firmware.hidden = !device || (!capabilities.firmwareQuery && !device.info.simulated);
	firmware.textContent = device?.info.simulated ? 'simulated' : device?.info.firmware?.version ? `FW ${device.info.firmware.version}` : 'FW ?';
	firmware.classList.toggle('older', device?.info.firmware?.status === 'older');
	firmware.title = device?.info.simulated ? 'This is not a real measurement' : (device?.info.firmware?.detail ?? 'Read the firmware version');

	const modes = $('#modes');
	const list = capabilities?.modes ?? [{ id: 'source', label: 'Source meter' }, { id: 'ampere', label: 'Ampere meter' }];
	const activeMode = state?.mode ?? settings.get('mode');
	const key = list.map((mode) => mode.id).join();
	if (modes.dataset.list !== key) {
		modes.dataset.list = key;
		modes.replaceChildren(...list.map((mode) => el('button', {
			type: 'button', title: mode.label, dataset: { mode: mode.id },
			onclick: () => setMode(mode.id),
		}, mode.label.replace(' meter', ''))));
	}
	for (const button of modes.children) {
		button.disabled = measuring;
		pressed(button, button.dataset.mode === activeMode);
	}

	const input = $('#voltage');
	if (document.activeElement !== input) input.value = (state?.voltage ?? settings.get('voltage')).toFixed(2);
	$('#voltageBox').title = activeMode === 'ampere' ? 'Voltage of your external supply; used for calibration and energy' : 'Voltage supplied to the target';

	const output = $('#output');
	output.disabled = !device;
	const unknown = state?.power === null;
	output.setAttribute('aria-pressed', unknown ? 'mixed' : String(!!state?.power));
	$('#outputState').textContent = unknown ? '?' : state?.power ? 'on' : 'off';
	$('#lampOutput').className = `lamp${unknown ? ' busy' : state?.power ? ' hot' : ''}`;
	output.title = unknown ? 'The output was on when you left. The instrument cannot tell whether it still is.' : '';

	$('#emptyText').textContent = device ? 'Connected. Press Start to record.' : 'Connect a PPK2 over USB, or look around with simulated data.';
	$('#emptyChoices').hidden = $('#emptyNote').hidden = !!device;

	const run = $('#run');
	run.disabled = !device;
	run.classList.toggle('running', measuring);
	$('#runLabel').textContent = measuring ? 'Stop' : 'Start';

	$('#status').textContent = device
		? `${device.info.name}${device.info.simulated ? ' (simulated)' : ''}: ${measuring ? 'recording' : state.sampling ? 'live, not recording' : 'ready'}`
		: recording?.length ? 'Not connected, showing the last recording' : 'Not connected';
}

function renderAll() {
	renderDevice();
	$('#empty').hidden = !!recording;
	$('#marker').disabled = !recording?.length && !measuring;
	pressed($('#live'), chart.follow);
	scheduleReadouts();
}

function renderSpans() {
	const rate = recording?.sampleRate ?? settings.get('sampleRate');
	const host = $('#spans');
	if (!host.children.length) {
		host.append(...SPANS.map(([seconds, label]) => el('button', { type: 'button', onclick: () => setSpan(seconds) }, label)));
	}
	SPANS.forEach(([seconds], k) => pressed(host.children[k], Math.abs(chart.span / rate / seconds - 1) < 0.001));
}

function setSpan(seconds) {
	settings.set('span', seconds);
	chart.setSpan(seconds * (recording?.sampleRate ?? settings.get('sampleRate')));
}

// ---- menus ---------------------------------------------------------------------

function connectMenu() {
	const items = [menuTitle('Instrument')];
	for (const type of DEVICE_TYPES) {
		const reason = type.available();
		items.push(menuItem(type.label, () => connect(type), { hint: reason === true ? type.hint : reason, disabled: reason !== true }));
	}
	if (device) {
		items.push(menuTitle(device.info.name));
		if (device.capabilities.calibration) items.push(menuItem('Calibration …', () => calibrationDialog(device), { hint: 'Show and back up the stored values' }));
		if (device.capabilities.firmwareQuery) items.push(menuItem('Firmware version …', () => firmwareDialog(device)));
		items.push(menuItem('Disconnect', () => disconnect().then(renderAll), { hint: device.state.power === false ? 'The output stays off' : 'The output stays on' }));
	}
	return items;
}

function fileMenu() {
	const none = !recording?.length;
	const busy = measuring;
	return [
		menuItem('New', startOver, { hint: measuring ? 'Goes on from zero' : 'Empty chart, Start begins at zero', disabled: none }),
		menuItem('Open …', () => { $('#filePicker').accept = IMPORT_ACCEPT; $('#filePicker').click(); }, { hint: '.nampio, .ppk2 or .ppk, or drop a file here', disabled: busy }),
		menuTitle('Save'),
		menuItem('Recording', saveNative, { hint: '.nampio, everything included', disabled: none || busy }),
		menuItem('For Nordic Power Profiler', () => exporting(async () => { download(await exportPpk2(recording), fileName(recording, 'ppk2')); saved = true; }), { hint: '.ppk2', disabled: none || busy }),
		menuItem('CSV …', chooseCsv, { hint: 'Everything, the window or the selection', disabled: none || busy }),
		menuItem('Chart as PNG', savePicture, { disabled: none }),
	];
}

function measureMenu() {
	return MEASUREMENTS.map((m) => menuItem(m.title, () => togglePanel(m.id), { hint: m.hint, checked: panels.has(m.id) }));
}

function setupMenu(refresh) {
	const toggle = (label, key, hint) => menuItem(label, () => settings.set(key, !settings.get(key)), { hint, checked: settings.get(key) });
	const select = (key, options, label) => {
		const node = el('select', { 'aria-label': label, onchange: () => settings.set(key, Number(node.value)) },
			options.map(([value, text]) => el('option', { value: String(value), selected: settings.get(key) === value }, text)));
		return node;
	};
	const maxLength = (rate) => duration(MAX_SAMPLES / rate, 3);
	return [
		menuTitle('Recording'),
		el('label', { class: 'menu-row' }, 'Samples per second', select('sampleRate', RATES.map((r) => [r, `${r.toLocaleString('en')} (max ${maxLength(r)})`]), 'Samples per second')),
		el('label', { class: 'menu-row' }, 'Voltage limit', select('voltageLimit', VOLTAGE_LIMITS.map((v) => [v, `${v.toFixed(1)} V`]), 'Voltage limit')),
		toggle('Smooth range switching', 'spikeFilter', 'Suppresses spikes when the instrument changes its range'),
		menuTitle('Logic channels'),
		el('div', { class: 'menu-channels' }, Array.from({ length: 8 }, (_, n) => el('button', {
			type: 'button', 'aria-pressed': String(!!((settings.get('digitalChannels') >> n) & 1)),
			onclick: () => { settings.set('digitalChannels', settings.get('digitalChannels') ^ (1 << n)); refresh(); },
		}, `D${n}`))),
		menuTitle('Display'),
		toggle('Charge in ampere hours', 'chargeInAh', 'Instead of coulomb'),
		menuItem('Dark case', () => settings.set('theme', settings.get('theme') === 'dark' ? 'light' : 'dark'), { checked: settings.get('theme') === 'dark' }),
		menuTitle('Behaviour'),
		toggle('Reconnect automatically', 'autoConnect', 'To an instrument you allowed before'),
		toggle('Ask before discarding a recording', 'confirmReplace', 'If it has not been saved as a file'),
	];
}

// ---- wiring ----------------------------------------------------------------------

async function toggleFullscreen(node) {
	if (document.fullscreenElement) return document.exitFullscreen();
	if (node.classList.contains('maximized')) return node.classList.remove('maximized');
	try {
		await node.requestFullscreen();
	} catch {
		node.classList.add('maximized'); // e.g. on an iPhone
	}
}

function applyTheme() {
	document.documentElement.dataset.theme = settings.get('theme');
	chart.readColors();
}

function addMarker() {
	if (!recording) return;
	const index = chart.selection && !measuring ? chart.selection.from : recording.length;
	// Pressing again must not stack markers. While measuring the place moves on,
	// so there a double click counts as one.
	const near = measuring ? 0.2 * recording.sampleRate : 0;
	if (recording.events.some((e) => e.type === 'marker' && Math.abs(e.index - index) <= near)) return;
	// Continue after the highest number, so that deleting never causes duplicates.
	const highest = Math.max(0, ...recording.events.map((e) => Number(/^M(\d+)$/.exec(e.label)?.[1] ?? 0)));
	recording.addEvent('marker', `M${highest + 1}`, index);
	markersChanged();
}

function markersChanged() {
	saved = false;
	store.flush();
	chart.redraw();
}

async function editMarker(marker) {
	const owner = recording;
	const input = el('input', { type: 'text', maxlength: '40', value: marker.label, 'aria-label': 'Name', onkeydown: (e) => {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		$('.dialog .primary').click();
	} });
	const answer = await dialog(
		'Marker',
		[el('label', { class: 'field' }, 'Name', input), el('p', { class: 'note' }, `At ${duration(marker.index / owner.sampleRate, 6)}. Drag its flag to move it.`)],
		[{ label: 'Delete', value: 'delete' }, { label: 'Cancel', value: null }, { label: 'Save', value: 'save', primary: true }],
	);
	if (answer === 'delete') owner.events.splice(owner.events.indexOf(marker), 1);
	else if (answer === 'save' && input.value.trim()) marker.label = input.value.trim();
	else return;
	if (owner === recording) markersChanged();
}

function wire() {
	attachMenu($('#connect'), connectMenu);
	attachMenu($('#fileMenu'), fileMenu);
	attachMenu($('#measureMenu'), measureMenu);
	attachMenu($('#setupMenu'), setupMenu);
	$('#firmware').addEventListener('click', () => { if (device && !device.info.simulated) firmwareDialog(device); });
	$('#emptyConnect').addEventListener('click', () => connect(deviceType('ppk2')));
	$('#emptyDemo').addEventListener('click', () => connect(deviceType('demo')));
	const availability = deviceType('ppk2').available();
	if (availability !== true) {
		$('#emptyConnect').disabled = true;
		$('#emptyNote').textContent = availability;
	}

	const voltage = $('#voltage');
	const parsed = () => parseFloat(voltage.value.replace(',', '.'));
	voltage.addEventListener('change', () => { const value = parsed(); voltage.blur(); setVoltage(value); });
	voltage.addEventListener('focus', () => voltage.select());
	voltage.addEventListener('keydown', (e) => { if (e.key === 'Enter') voltage.blur(); });
	const stepVoltage = (direction) => {
		const limit = settings.get('voltageLimit');
		const now = device?.state.voltage ?? settings.get('voltage');
		const next = Math.round((now + direction * VOLTAGE_STEP) * 100) / 100;
		// From an odd value go to the limit first instead of refusing.
		setVoltage(direction > 0 && now < limit ? Math.min(limit, next) : direction < 0 && now > 0.8 ? Math.max(0.8, next) : next);
	};
	$('#voltUp').addEventListener('click', () => stepVoltage(1));
	$('#voltDown').addEventListener('click', () => stepVoltage(-1));
	$('#output').addEventListener('click', toggleOutput);
	$('#trigger').addEventListener('click', () => settings.set('triggerOn', !settings.get('triggerOn')));
	$('#run').addEventListener('click', () => (measuring ? stop() : start()));

	$('#fit').addEventListener('click', () => chart.fit());
	$('#live').addEventListener('click', () => chart.setFollow(!chart.follow));
	$('#tool').addEventListener('click', () => settings.set('tool', settings.get('tool') === 'select' ? 'pan' : 'select'));
	$('#marker').addEventListener('click', addMarker);
	$('#ylock').addEventListener('click', () => chart.setYLock(!chart.yLock));
	$('#ylog').addEventListener('click', () => settings.set('yScale', settings.get('yScale') === 'log' ? 'linear' : 'log'));
	$('#fullscreen').addEventListener('click', () => toggleFullscreen($('#workspace')));
	$('#help').addEventListener('click', aboutDialog);

	$('#readSelection h3').append(
		el('button', { type: 'button', class: 'link', onclick: () => chart.zoomToSelection() }, 'Zoom'),
		el('button', { type: 'button', class: 'link', onclick: () => chart.setSelection(null) }, 'Clear'));
	$('#readSelection').append(el('p', { class: 'note' }, matchMedia('(pointer: coarse)').matches
		? 'Touch, hold and drag on the chart to measure a range.'
		: 'Hold Shift and drag on the chart to measure a range.'));

	chart.on('view', () => { renderSpans(); scheduleReadouts(); });
	chart.on('selection', scheduleReadouts);
	chart.on('follow', (on) => pressed($('#live'), on));
	chart.on('marker', editMarker);
	chart.on('markermoved', markersChanged);
	chart.on('ylock', (on) => pressed($('#ylock'), on));

	settings.on('tool', (tool) => { chart.tool = tool; pressed($('#tool'), tool === 'select'); });
	settings.on('yScale', (scale) => { chart.setYScale(scale); pressed($('#ylog'), scale === 'log'); });
	settings.on('theme', applyTheme);
	settings.on('digitalChannels', (mask) => { chart.channels = mask; chart.redraw(); });
	settings.on('chargeInAh', scheduleReadouts);
	settings.on('spikeFilter', (on) => device?.setSpikeFilter(on));
	settings.on('voltageLimit', (limit) => { if ((device?.state.voltage ?? settings.get('voltage')) > limit) setVoltage(limit); });
	settings.on('sampleRate', () => { if (measuring) toast('The new sample rate applies to the next recording.'); });

	$('#filePicker').addEventListener('change', (e) => { loadFile(e.target.files[0]); e.target.value = ''; });
	addEventListener('dragover', (e) => e.preventDefault());
	addEventListener('drop', (e) => { e.preventDefault(); loadFile(e.dataTransfer.files[0]); });

	addEventListener('keydown', (e) => {
		if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, select, textarea, dialog')) return;
		// Somebody who works with the keyboard expects Space to press the focused button.
		if (e.key === ' ' && e.target.matches?.('button:focus-visible')) return;
		const action = {
			' ': () => { if (device) $('#run').click(); },
			ArrowLeft: () => chart.pan(-0.2),
			ArrowRight: () => chart.pan(0.2),
			'+': () => chart.zoom(0.8),
			'-': () => chart.zoom(1.25),
			0: () => chart.fit(),
			l: () => chart.setFollow(true),
			m: () => { if (!e.repeat) addMarker(); },
			f: () => toggleFullscreen($('#workspace')),
			o: () => { if (device) toggleOutput(); },
			t: () => settings.set('triggerOn', !settings.get('triggerOn')),
			n: () => trigger.step(1),
			p: () => trigger.step(-1),
			Escape: () => { if (chart.selection) chart.setSelection(null); else $('#workspace').classList.remove('maximized'); },
		}[e.key];
		if (!action) return;
		e.preventDefault();
		action();
	});

	addEventListener('beforeunload', (e) => { if (measuring && !device?.info.simulated) e.preventDefault(); });
	addEventListener('pagehide', () => { store.flush(); device?.close(); });
	addEventListener('visibilitychange', async () => {
		// The browser drops the wake lock whenever the page is hidden.
		if (!document.hidden && measuring) wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
	});
	navigator.serial?.addEventListener('connect', () => { if (!device && !connecting) reconnectKnown(); });
}

async function main() {
	chart.yScale = settings.get('yScale');
	chart.tool = settings.get('tool');
	pressed($('#tool'), chart.tool === 'select');
	chart.channels = settings.get('digitalChannels');
	pressed($('#ylog'), chart.yScale === 'log');
	chart.view = { from: 0, to: settings.get('span') * settings.get('sampleRate') };
	applyTheme();
	wire();
	renderSpans();
	renderAll();
	// A new user sees what the app can do; what is closed stays closed.
	const open = settings.firstUse ? MEASUREMENTS.filter((m) => m.initial).map((m) => m.id) : settings.get('panels');
	for (const id of open) togglePanel(id, true);
	try {
		const previous = await store.restore();
		if (previous && !recording) {
			store.adopt(previous);
			show(previous, { asSaved: !!previous.meta.device?.simulated });
			toast(`Restored the last recording (${duration(previous.duration)}, ${si(previous.stats(0, previous.length).mean, 'A')} on average).`);
		}
	} catch {
		// No storage: everything works, only the backup is missing.
	}
	await reconnectKnown();
	watchForUpdates();
}

main();
