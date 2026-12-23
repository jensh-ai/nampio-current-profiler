// The trigger bar: settings of the trigger, and keys that jump from one
// trigger point to the next, for example across long sleep phases.
import { si } from '../core/format.js';
import { analyzePeriodic } from '../measure/periodic.js';
import { TriggerScanner, upperBound } from '../measure/trigger.js';
import { $, el, toast } from './dom.js';

const FOLLOW_INTERVAL_MS = 300; // hold short windows, otherwise they flicker
const LEVEL_MIN = 1e-7;
const LEVEL_MAX = 1;

const SETTINGS = ['triggerOn', 'triggerSource', 'triggerEdge', 'triggerLevel', 'triggerQuiet'];

export class TriggerBar {
	#settings;
	#chart;
	#recording = null;
	#scanner = null;
	#current = -1; // index of the point with the line, -1 for none
	#since = 0; // following ignores trigger points before this sample
	#armedAt = 0; // single mode: first sample that may trigger
	#shown = null; // while following: { point, at: time of the jump }
	#onSingle;
	#rescanTimer = null;

	/** @param {() => void} onSingle called when a single trigger is complete */
	constructor(settings, chart, onSingle) {
		this.#settings = settings;
		this.#chart = chart;
		this.#onSingle = onSingle;
		this.#build();
		chart.liveView = (span) => this.#liveView(span);
		chart.on('triggerlevel', (level) => this.#setLevel(level));
		chart.on('triggerposition', (place) => this.#setPlace(place));
		chart.on('view', () => this.#renderPosition());
		for (const key of SETTINGS) settings.on(key, () => this.#rescanSoon());
		settings.on('triggerMode', () => { this.#rearm(); this.render(); });
		this.render();
	}

	setRecording(recording) {
		this.#recording = recording;
		this.#armedAt = this.#since = 0;
		this.#rescan();
	}

	/** The recording is continued: only what comes now may move or stop it. */
	arm() {
		this.#rearm();
		this.#since = this.#recording.length;
		this.#shown = null;
	}

	/** Where a trigger point is shown, as a fraction of the window. */
	get #place() { return this.#settings.get('triggerPosition'); }

	/** New samples have arrived; call before the chart advances. */
	advance() {
		if (!this.#scanner) return;
		const before = this.#scanner.points.length;
		this.#scanner.scan();
		const mode = this.#settings.get('triggerMode');
		if (this.#scanner.points.length !== before) {
			if (mode === 'mark' && this.#chart.follow) this.#current = this.#scanner.points.length - 1;
			this.#publish();
			this.#renderPosition();
		}
		if (mode !== 'single') return;
		const hit = this.#firstSince(this.#armedAt);
		if (hit !== undefined && this.#complete(hit)) {
			this.#armedAt = Infinity;
			this.#onSingle();
			this.jumpTo(this.#scanner.points.indexOf(hit));
		}
	}

	/** Jump to the next (+1) or previous (-1) trigger point. */
	step(direction) {
		const points = this.#scanner?.points ?? [];
		if (!points.length) return;
		let target;
		if (this.#isCurrent()) {
			target = this.#current + direction;
		} else {
			const reference = this.#chart.view.from + this.#place * this.#chart.span;
			const after = upperBound(points, reference);
			target = direction > 0 ? after : after - 1;
		}
		if (target >= 0 && target < points.length) this.jumpTo(target);
	}

	jumpTo(index) {
		const point = this.#scanner.points[index];
		const span = this.#chart.span;
		this.#current = index;
		this.#chart.setView(point - this.#place * span, point + (1 - this.#place) * span);
		this.#publish();
		this.#renderPosition();
	}

	render() {
		const get = (key) => this.#settings.get(key);
		const on = get('triggerOn');
		$('#triggerBar').hidden = !on;
		$('#trigger').setAttribute('aria-pressed', String(on));
		this.source.value = get('triggerSource');
		this.edge.value = get('triggerEdge');
		this.mode.value = get('triggerMode');
		if (document.activeElement !== this.level) this.level.value = String(Number((get('triggerLevel') * 1000).toPrecision(4)));
		if (document.activeElement !== this.quiet) this.quiet.value = String(Number((get('triggerQuiet') * 1000).toPrecision(4)));
		this.levelBox.hidden = this.auto.hidden = get('triggerSource') !== 'current';
		this.#renderPosition();
	}

	#build() {
		const settings = this.#settings;
		const select = (label, key, options) => el('select', { 'aria-label': label, title: label, onchange: (e) => settings.set(key, e.target.value) },
			options.map(([value, text]) => el('option', { value }, text)));
		const number = (label, apply) => el('input', { type: 'text', inputmode: 'decimal', 'aria-label': label, autocomplete: 'off',
			onchange: (e) => { apply(parseFloat(e.target.value.replace(',', '.')) / 1000); e.target.blur(); this.render(); },
			onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); } });

		this.source = select('Trigger source', 'triggerSource', [['current', 'Current'], ...Array.from({ length: 8 }, (_, n) => [`D${n}`, `D${n}`])]);
		this.edge = select('Trigger edge', 'triggerEdge', [['rising', '↑ rising'], ['falling', '↓ falling'], ['both', '↕ both']]);
		this.level = number('Trigger level in milliampere', (v) => this.#setLevel(v));
		this.levelBox = el('label', { title: 'Can also be dragged at the left edge of the chart' }, 'Level ', this.level, ' mA');
		this.auto = el('button', { type: 'button', title: 'Choose a level between the quiet and the active current of the window', onclick: () => this.#autoLevel() }, 'Auto');
		this.quiet = number('Quiet time in milliseconds', (v) => { if (v >= 0 && v <= 3600) settings.set('triggerQuiet', v); });
		this.mode = select('What a trigger does while measuring', 'triggerMode', [['mark', 'Mark only'], ['follow', 'Show latest'], ['single', 'Stop after one']]);
		this.previous = el('button', { type: 'button', title: 'Previous trigger point (P)', 'aria-label': 'Previous trigger point', onclick: () => this.step(-1) }, '◀');
		this.position = el('output', { class: 'trigger-position' });
		this.next = el('button', { type: 'button', title: 'Next trigger point (N)', 'aria-label': 'Next trigger point', onclick: () => this.step(1) }, '▶');
		$('#triggerBar').append(
			this.source, this.edge, this.levelBox, this.auto,
			el('label', { title: 'An edge only counts if the signal stayed on the other side of the level for this long before. Joins bursts to one trigger point.' }, 'after quiet ', this.quiet, ' ms'),
			this.mode, el('span', { class: 'gap' }),
			el('span', { class: 'trigger-steps' }, this.previous, this.position, this.next));
	}

	#setLevel(level) {
		if (!Number.isFinite(level)) return;
		this.#settings.set('triggerLevel', Number(Math.min(LEVEL_MAX, Math.max(LEVEL_MIN, level)).toPrecision(3)));
	}

	#setPlace(place) {
		this.#settings.set('triggerPosition', Number(Math.min(0.95, Math.max(0.05, place)).toFixed(3)));
		// Take the point along: at once if one is shown, otherwise with the next jump
		if (this.#chart.follow && this.#settings.get('triggerMode') !== 'mark') this.#chart.advance();
		else if (this.#isCurrent() && !this.#chart.follow) this.jumpTo(this.#current);
		this.#publish();
	}

	#autoLevel() {
		const view = this.#chart.view;
		const found = this.#recording?.length ? analyzePeriodic(this.#recording, view.from, view.to) : null;
		if (!found) return toast('There is no data in the window yet.');
		this.#setLevel(found.threshold);
	}

	#rearm() { this.#armedAt = this.#recording?.length ?? 0; }

	// Typing and dragging change the settings quickly; a search over a long
	// recording should not run for every step.
	#rescanSoon() {
		this.render();
		this.#publish();
		this.#rescanTimer ??= setTimeout(() => { this.#rescanTimer = null; this.#rearm(); this.#rescan(); }, 100);
	}

	#rescan() {
		const get = (key) => this.#settings.get(key);
		const old = this.#current >= 0 ? this.#scanner?.points[this.#current] : undefined;
		this.#current = -1;
		this.#shown = null;
		this.#scanner = get('triggerOn') && this.#recording
			? new TriggerScanner(this.#recording, { source: get('triggerSource'), edge: get('triggerEdge'), level: get('triggerLevel'), quiet: get('triggerQuiet') })
			: null;
		const points = this.#scanner?.scan() ?? [];
		if (old !== undefined && points.length) {
			// Other settings, other points: stay with the closest one in the window
			const after = upperBound(points, old - 1);
			const closest = after === points.length || (after > 0 && old - points[after - 1] < points[after] - old) ? after - 1 : after;
			if (this.#inView(points[closest])) this.#current = closest;
		}
		this.#publish();
		this.render();
	}

	#publish() {
		const on = this.#settings.get('triggerOn');
		this.#chart.trigger = on
			? {
				points: this.#scanner?.points ?? [],
				falling: this.#scanner?.falling ?? [],
				current: this.#scanner?.points[this.#current] ?? null,
				position: this.#place,
				level: this.#settings.get('triggerSource') === 'current' ? this.#settings.get('triggerLevel') : null,
			}
			: null;
		this.#chart.redraw();
	}

	#isCurrent() {
		return this.#current >= 0 && this.#inView(this.#scanner.points[this.#current]);
	}

	#inView(point) { return point >= this.#chart.view.from && point <= this.#chart.view.to; }

	#renderPosition() {
		if (!this.position) return;
		const points = this.#scanner?.points ?? [];
		const current = this.#isCurrent();
		const reference = this.#chart.view.from + this.#place * this.#chart.span;
		const before = current ? this.#current : upperBound(points, reference);
		this.previous.disabled = before <= 0;
		this.next.disabled = current ? this.#current >= points.length - 1 : before >= points.length;
		const count = `${points.length}${this.#scanner?.full ? '+' : ''}`;
		this.position.textContent = current ? `${this.#current + 1} / ${count}` : count;
		this.position.title = points.length ? `${count} trigger points` : `No trigger points${this.#settings.get('triggerSource') === 'current' ? ` at ${si(this.#settings.get('triggerLevel'), 'A', 3)}` : ''}`;
	}

	// ---- while measuring ------------------------------------------------

	#complete(point) { return this.#recording.length >= point + (1 - this.#place) * this.#chart.span; }

	#firstSince(index) {
		const points = this.#scanner.points;
		return points[upperBound(points, index - 1)];
	}

	#follow(point) {
		const index = upperBound(this.#scanner.points, point) - 1;
		if (index === this.#current) return;
		this.#current = index;
		this.#publish();
	}

	/**
	 * Start of the window while following; undefined for the live edge. The
	 * window goes to a trigger point at once and then fills with the samples
	 * that arrive. Like on an oscilloscope the next trigger has to wait until the
	 * window is full, otherwise frequent triggers would never show a complete one.
	 */
	#liveView(span) {
		const mode = this.#settings.get('triggerMode');
		if (!this.#scanner || mode === 'mark') return undefined;
		const start = (point) => point - this.#place * span;
		if (mode === 'single') {
			const hit = this.#firstSince(this.#armedAt);
			if (hit === undefined) return undefined;
			this.#follow(hit);
			return start(hit);
		}
		const latest = this.#scanner.points.at(-1);
		if (latest === undefined || latest < this.#since) return undefined;
		const now = performance.now();
		if (this.#shown === null || (latest >= this.#shown.point + (1 - this.#place) * span && now - this.#shown.at >= FOLLOW_INTERVAL_MS)) {
			this.#shown = { point: latest, at: now };
			this.#follow(latest);
		}
		return start(this.#shown.point);
	}
}
