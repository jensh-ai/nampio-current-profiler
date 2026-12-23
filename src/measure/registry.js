// Measurement panels. The Measure menu is built from this list; adding a
// measurement means adding an entry here. See docs/adding-a-measurement.md.
//
// Entry: {
//   id, title, hint,
//   create(host) returns {
//     body         DOM node shown in the panel
//     update(ctx)  called when the range or the data changed, returns overlays
//   }
//   live         optional: true if the panel shows the running signal instead of
//                the recording. The instrument then measures as long as the
//                panel is open, also without a recording, and instead of
//                update() the panel implements
//     samples(current, sampleRate)  every packet, at the full rate, in ampere
//     reset()                       the signal has ended or changed
// }
// host.refresh() asks for an update, e.g. after an option was changed;
// host.setTitle(text) changes the heading of the panel.
// ctx: { recording, from, to, source: 'selection' | 'window', voltage, chargeInAh }
import { chargeParts, durationParts, siParts } from '../core/format.js';
import { el } from '../ui/dom.js';
import { analyzeBaseLoad } from './baseload.js';
import { MeterStats } from './meter.js';
import { analyzePeriodic } from './periodic.js';

export function tile(label, parts, { main = false, title } = {}) {
	return el('div', { class: `tile${main ? ' main' : ''}`, title },
		el('span', { class: 'tile-label' }, label),
		el('span', { class: 'tile-value' }, parts.number, el('span', { class: 'unit' }, ` ${parts.unit}`)));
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
					tile(`Charge ${side} base`, charge(r.extraCharge), { main: true }),
					tile('Mean while active', current(r.activeMean), { title: `Average ${side} the base load while the ${r.shape} lasts` }),
					tile('Active time', durationParts(r.activeSeconds)),
					tile(dip ? 'Deepest below base' : 'Peak above base', current(r.peak)),
					tile('Base load', current(r.base), { title: 'Interpolated between both ends of the selection' }),
					tile('Total charge', charge(r.totalCharge)),
					ctx.voltage ? tile(`Energy ${side} base`, siParts(r.extraCharge * ctx.voltage, 'J')) : null,
				];
			({ kind: used, detected } = r);
			say('');
			values.replaceChildren(...tiles.filter(Boolean));
			warning.hidden = !r.uneven;
			reading.textContent = `Read as ${r.shape} (${mode === 'auto' ? 'detected' : 'chosen'}). `;
			button.textContent = `Read as ${other()}`;
			return [...(r.areas ? [{ type: 'areas', areas: r.areas }] : []), { type: 'line', points: r.line }];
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

const METER_READING = 0.1; // seconds averaged for the large number
const METER_WINDOW = 2; // seconds for variance, minimum and maximum
const METER_INTERVAL_MS = 200;

function meterPanel() {
	let stats = null;
	let rate = 0;
	let due = 0;
	const body = el('div', { class: 'tiles' });
	const show = () => {
		const now = stats?.read(METER_READING);
		const s = stats?.read(METER_WINDOW);
		const current = (v) => siParts(v ?? NaN, 'A');
		const deviation = current(s?.deviation);
		// The square of the unit shown for the standard deviation, so (nA)² etc.
		const variance = s?.variance > 0
			? { number: String(Number((parseFloat(deviation.number) ** 2).toPrecision(4))), unit: `(${deviation.unit})²` }
			: { number: s ? '0' : '–', unit: 'A²' };
		const window = `Of all samples in the last ${METER_WINDOW} s`;
		body.replaceChildren(
			tile('DC current', current(now?.mean), { main: true, title: `Average of the last ${METER_READING * 1000} ms` }),
			tile('Std. deviation, 2 s', deviation, { title: window }),
			tile('Variance, 2 s', variance, { title: window }),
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
	{ id: 'meter', title: 'DC meter', hint: 'Present current and its variance, also without a recording', live: true, create: meterPanel },
	{ id: 'baseload', title: 'Above or below base load', hint: 'Charge of a peak or a dip, height of a step', create: baseLoadPanel },
	{ id: 'periodic', title: 'Periodic events', hint: 'Find recurring events and their period', create: periodicPanel },
];
