// Measurement panels. The Measure menu is built from this list; adding a
// measurement means adding an entry here. See docs/adding-a-measurement.md.
//
// Entry: {
//   id, title, hint,
//   create(host) returns {
//     body         DOM node shown in the panel
//     update(ctx)  called when the range or the data changed, returns overlays
//   }
//   initial      optional: true if the panel is open on the first visit
//   large        optional: true if the panel can be enlarged
//   live         optional: true if the panel shows the running signal instead of
//                the recording. The instrument then measures as long as the
//                panel is open, also without a recording, and instead of
//                update() the panel implements
//     samples(current, sampleRate)  every packet, at the full rate, in ampere
//     reset()                       the signal has ended or changed
// }
// host.refresh() asks for an update of this panel, e.g. after an option was changed;
// host.setTitle(text) changes the heading of the panel; host.supply() is
// { power, voltage } of the instrument, or null without one.
// ctx: { recording, from, to, source: 'selection' | 'window', chargeInAh }
import { chargeParts, duration, durationParts, si, siParts } from '../core/format.js';
import { el } from '../ui/dom.js';
import { HistogramView, barRange, percent } from '../ui/histogram-view.js';
import { analyzeBaseLoad } from './baseload.js';
import { BAR_COUNTS, analyzeHistogram, bars, percentile, shareBelow, valueAt } from './histogram.js';
import { MeterStats } from './meter.js';
import { analyzePeriodic } from './periodic.js';

/** `main` makes the value large: true for the whole width, 'half' for two side by side. */
export function tile(label, parts, { main = false, title } = {}) {
	return el('div', { class: `tile${main ? ' main' : ''}${main === 'half' ? ' half' : ''}`, title },
		el('span', { class: 'tile-label' }, label),
		el('span', { class: 'tile-value' }, parts.number, el('span', { class: 'unit' }, ` ${parts.unit}`)));
}

/** Tile for the result of Recording.energy(); null if no voltage is known. */
export function energyTile(label, energy) {
	if (!energy) return null;
	const { value, min, max } = energy;
	const mixed = min !== max;
	const node = tile(label, siParts(value, 'J'), { title: value === null
		? 'The voltage at the beginning of this range is not known'
		: mixed ? `Calculated part by part, with voltages from ${min.toFixed(2)} to ${max.toFixed(2)} V` : max === 0 ? 'The output was off' : `At ${min.toFixed(2)} V` });
	if (mixed && value !== null) node.append(el('span', { class: 'tile-extra' }, `${min.toFixed(2)}–${max.toFixed(2)} V`));
	return node;
}

const note = (text) => el('p', { class: 'note' }, text);

function baseLoadPanel(host) {
	let mode = 'auto';
	let detected = 'pulse';
	let used = 'pulse';
	const other = () => (used === 'step' ? 'pulse' : 'step');
	// The button must survive updates, see the note on rendering in main.js.
	const button = el('button', { type: 'button', class: 'link', onclick: () => { mode = other() === detected ? 'auto' : other(); host.refresh(); } });
	const message = note('');
	const values = el('div', { class: 'tiles' });
	const warning = el('p', { class: 'note warn' }, 'The range starts and ends at very different levels, so the base load is a guess. Move the edges to a quiet part before and after the activity.');
	const reading = el('span');
	const result = el('div', {}, values, warning, el('p', { class: 'note' }, reading, button));
	const body = el('div', {}, message, result);
	const say = (text) => {
		if (text) host.setTitle('Above or below base load');
		message.textContent = text;
		message.hidden = !text;
		result.hidden = !!text;
	};
	return {
		body,
		update(ctx) {
			if (ctx.source !== 'selection') {
				say('Select a range that starts and ends on the base load: hold Shift and drag, or touch, hold and drag.');
				return [];
			}
			const r = analyzeBaseLoad(ctx.recording, ctx.from, ctx.to, mode);
			if (!r) {
				say('The range is too short.');
				return [];
			}
			const current = (v) => siParts(v, 'A');
			const charge = (v) => chargeParts(v, ctx.chargeInAh);
			const signed = (v) => { const p = current(Math.abs(v)); return { ...p, number: (v < 0 ? '−' : '+') + p.number }; };
			const dip = r.shape === 'dip';
			const side = dip ? 'below' : 'above';
			host.setTitle({ step: 'Step of the load', dip: 'Below base load', peak: 'Above base load' }[r.shape]);
			const tiles = r.kind === 'step'
				? [
					tile('Step', signed(r.jump), { main: true }),
					tile('Before', current(r.before)),
					tile('After', current(r.after)),
					tile('At', durationParts(r.at / ctx.recording.sampleRate)),
				]
				: [
					tile(`Charge ${side} base`, charge(r.extraCharge), { main: 'half' }),
					tile('Mean while active', current(r.activeMean), { main: 'half', title: `Average ${side} the base load while the ${r.shape} lasts` }),
					tile('Active time', durationParts(r.activeSeconds)),
					tile(dip ? 'Deepest below base' : 'Peak above base', current(r.peak)),
					tile('Base load', current(r.base), { title: 'Interpolated between both ends of the selection' }),
					tile('Total charge', charge(r.totalCharge)),
					energyTile(`Energy ${side} base`, r.extraEnergy),
				];
			({ kind: used, detected } = r);
			say('');
			values.replaceChildren(...tiles.filter(Boolean));
			warning.hidden = !r.uneven;
			reading.textContent = `Read as ${r.shape} (${mode === 'auto' ? 'detected' : 'chosen'}). `;
			button.textContent = `Read as ${other()}`;
			const text = ({ number, unit }) => `${number} ${unit}`;
			const line = { type: 'line', points: r.line };
			if (r.kind === 'step') {
				return [line, { type: 'delta', places: [{ from: r.at, to: r.at, low: r.before, high: r.after }], lines: [text(signed(r.jump))] }];
			}
			const places = r.areas.map((a) => ({ from: a.from, to: a.to, low: (a.baseFrom + a.baseTo) / 2, high: (a.levelFrom + a.levelTo) / 2 }));
			const lines = [text(signed(dip ? -r.activeMean : r.activeMean))];
			// The charge belongs to all pulses together
			if (places.length === 1) lines.push(text(charge(r.extraCharge)));
			return [{ type: 'areas', areas: r.areas }, line, { type: 'delta', places, lines, time: true }];
		},
	};
}

const THRESHOLD_MIN = 1e-7; // ampere

function periodicPanel(host) {
	let threshold; // undefined: automatic
	const input = el('input', { type: 'number', min: '0', step: 'any', placeholder: 'auto', 'aria-label': 'Threshold in milliampere', onchange: () => {
		const value = parseFloat(input.value);
		threshold = value > 0 ? value / 1000 : undefined;
		if (threshold === undefined) input.value = '';
		host.refresh();
	} });
	const automatic = el('button', { type: 'button', onclick: () => { threshold = undefined; input.value = ''; host.refresh(); } }, 'Auto');
	const output = el('div');
	const body = el('div', {}, output,
		el('div', { class: 'inline' }, el('label', { title: 'Can also be dragged at the right edge of the chart' }, 'Threshold ', input, ' mA '), automatic));
	let timer = null;
	const drag = (value) => {
		threshold = Number(Math.max(THRESHOLD_MIN, value).toPrecision(3));
		input.value = String(Number((threshold * 1000).toPrecision(3)));
		timer ??= setTimeout(() => { timer = null; host.refresh(); }, 80);
	};
	return {
		body,
		update(ctx) {
			const r = analyzePeriodic(ctx.recording, ctx.from, ctx.to, { threshold });
			if (!r) {
				output.replaceChildren(note('The range is too short.'));
				return [];
			}
			const level = { type: 'level', value: r.threshold, label: threshold === undefined ? 'threshold (auto)' : 'threshold', letter: 'P', onDrag: drag };
			automatic.disabled = threshold === undefined;
			if (r.tooMany) {
				output.replaceChildren(note('Too many events. Choose a shorter range or a higher threshold.'));
				return [level];
			}
			const range = ctx.source === 'selection' ? 'selection' : 'window';
			if (!r.groups.length) {
				output.replaceChildren(note(`Fewer than three similar events in the ${range}. Show a longer time or change the threshold.`));
			} else {
				output.replaceChildren(...r.groups.map((g, i) => {
					const jitter = durationParts(g.jitter, 3);
					return el('section', { class: 'group' },
						el('h4', {}, el('span', { class: 'group-mark', style: `--level:${i}` }), `Event ${String.fromCharCode(65 + i)}`,
							el('span', { class: 'aside' }, `${g.count} in ${range}${g.missed ? `, ${g.missed} hidden or missing` : ''}`)),
						el('div', { class: 'tiles' },
							tile(g.regular ? 'Period' : 'Mean interval', durationParts(g.period, 5), { main: true }),
							tile('Rate', siParts(g.frequency, 'Hz')),
							tile('Jitter (RMS)', jitter),
							tile('Length', durationParts(g.length)),
							tile('Charge per event', chargeParts(g.charge, ctx.chargeInAh)),
							tile('Peak', siParts(g.peak, 'A')),
							tile('Share of average', siParts(g.meanCurrent, 'A'), { title: 'What these events add to the average current' })),
						g.regular ? null : note('These events do not follow a steady rhythm.'));
				}));
			}
			return [level, { type: 'spans', spans: r.events.map((e) => ({ from: e.start, to: e.end, group: e.group })) }];
		},
	};
}

function histogramPanel(host) {
	let scale = 'auto';
	let logShare = false;
	let count = 100;
	let key = null; // what `result` was computed for
	let result = null;
	let cost = 0; // milliseconds of the last count
	let counted = 0;
	let timer = null;
	const toggle = (label, title, onclick) => el('button', { type: 'button', title, onclick: () => { onclick(); host.refresh(); } }, label);
	const logCurrent = toggle('Log current', 'Logarithmic axis for the current', () => { scale = result?.scale === 'log' ? 'linear' : 'log'; });
	const logTime = toggle('Log time', 'Logarithmic axis for the share of time, shows rare values', () => { logShare = !logShare; });
	const select = el('select', { 'aria-label': 'Number of bars', onchange: () => { count = Number(select.value); host.refresh(); } },
		BAR_COUNTS.map((n) => el('option', { value: String(n), selected: n === count }, `${n} bars`)));
	const view = new HistogramView(() => host.refresh());
	const reading = el('p', { class: 'note reading' });
	const values = el('div', { class: 'tiles' });
	const content = el('div', { class: 'histogram-content' }, view.canvas, reading, el('div', { class: 'inline keys' }, logCurrent, logTime, select), values);
	const message = note('No valid samples in this range.');
	return {
		body: el('div', { class: 'histogram-body' }, message, content),
		update(ctx) {
			const from = Math.round(ctx.from);
			const to = Math.round(ctx.to);
			// Pointing at a bar or changing its width needs no new count
			if (!key || key.recording !== ctx.recording || key.from !== from || key.to !== to || key.scale !== scale) {
				// A long range takes a while; keep most of the time free for the rest
				const wait = counted + cost * 5 - performance.now();
				if (cost > 40 && wait > 0 && key?.recording === ctx.recording && key.scale === scale) {
					timer ??= setTimeout(() => { timer = null; host.refresh(); }, wait);
				} else {
					const start = performance.now();
					result = analyzeHistogram(ctx.recording, from, to, scale);
					key = { recording: ctx.recording, from, to, scale };
					counted = performance.now();
					cost = counted - start;
				}
			}
			message.hidden = !!result;
			content.hidden = !result;
			if (!result) return [];
			const h = result;
			const counts = bars(h, count);
			view.show({ histogram: h, counts, logShare, color: ctx.source === 'selection' ? 'select' : 'trace' });
			logCurrent.setAttribute('aria-pressed', String(h.scale === 'log'));
			logTime.setAttribute('aria-pressed', String(logShare));
			const seconds = (n) => duration(n / ctx.recording.sampleRate, 3);
			const { bar, moving, fixed } = view;
			const share = (part) => `${percent(part)} %, ${seconds(part * h.total)}`;
			const lines = [];
			if (bar !== null) lines.push(`Bar ${barRange(h, bar, count)}: ${share((bar < 0 ? h.floor : counts[bar]) / h.total)}`);
			if (fixed !== null) {
				const below = shareBelow(h, fixed);
				lines.push(moving === null
					? `Below ${si(fixed, 'A')}: ${share(below)}. Above: ${share(1 - below)}`
					: `Between the cursors: ${share(Math.abs(shareBelow(h, moving) - below))}`);
			}
			reading.textContent = lines.join('\n') || `Of the ${ctx.source}, ${seconds(h.total)}. Point at a bar, or click to set a cursor.`;
			const current = (v) => (v === -Infinity ? { number: '≤ 100', unit: 'nA' } : siParts(v, 'A'));
			const highest = counts.indexOf(Math.max(...counts));
			values.replaceChildren(
				tile('Median', current(percentile(h, 0.5)), { title: 'Half of the time the current is lower' }),
				tile('Most frequent', current(h.floor > counts[highest] ? -Infinity : valueAt(h, (highest + 0.5) / count)), { title: 'Centre of the highest bar; depends on the number of bars' }),
				tile('5 % of time below', current(percentile(h, 0.05))),
				tile('5 % of time above', current(percentile(h, 0.95))));
			// Close levels would print their labels on top of each other
			return [fixed, moving].filter((v) => v !== null).map((value) => ({ type: 'level', value, label: value === (moving ?? fixed) ? si(value, 'A') : '' }));
		},
	};
}

const METER_READING = 0.1; // seconds averaged for the large number
const METER_WINDOW = 2; // seconds for deviation, minimum and maximum
const METER_INTERVAL_MS = 200;

function meterPanel(host) {
	let stats = null;
	let rate = 0;
	let due = 0;
	const body = el('div', { class: 'tiles' });
	const supply = () => {
		const state = host.supply();
		if (!state) return { number: '–', unit: 'V' };
		if (state.power === false) return { number: 'off', unit: '' };
		return { number: state.voltage.toFixed(2), unit: state.power ? 'V' : 'V, on or off?' };
	};
	const show = () => {
		const now = stats?.read(METER_READING);
		const s = stats?.read(METER_WINDOW);
		const current = (v) => siParts(v ?? NaN, 'A');
		const deviation = current(s?.deviation);
		const window = `Of all samples in the last ${METER_WINDOW} s`;
		body.replaceChildren(
			tile('DC current', current(now?.mean), { main: true, title: `Average of the last ${METER_READING * 1000} ms` }),
			tile('Voltage', supply(), { title: 'As set, the instrument does not measure it' }),
			tile('Std. deviation, 2 s', deviation, { title: window }),
			tile('Min, 2 s', current(s?.min), { title: window }),
			tile('Max, 2 s', current(s?.max), { title: window }));
	};
	show();
	return {
		body,
		samples(current, sampleRate) {
			if (!stats || rate !== sampleRate) stats = new MeterStats(rate = sampleRate, METER_WINDOW);
			stats.push(current);
			if (performance.now() < due) return;
			due = performance.now() + METER_INTERVAL_MS;
			show();
		},
		reset() {
			stats = null;
			due = 0;
			show();
		},
	};
}

export const MEASUREMENTS = [
	{ id: 'meter', title: 'DC meter', hint: 'Present current and how much it varies, also without a recording', live: true, initial: true, create: meterPanel },
	{ id: 'baseload', title: 'Above or below base load', hint: 'Charge of a peak or a dip, height of a step', initial: true, create: baseLoadPanel },
	{ id: 'periodic', title: 'Periodic events', hint: 'Find recurring events and their period', create: periodicPanel },
	{ id: 'histogram', title: 'Histogram', hint: 'How long each current flows', large: true, initial: true, create: histogramPanel },
];
