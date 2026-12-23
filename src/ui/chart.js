// Time chart on a canvas: current envelope and mean, logic channels, events,
// selection, cursor and overlays of the measurement panels, plus the minimap.
//
// Positions on the time axis are sample indices (fractions allowed), so the
// chart does not care about the sample rate except for labels.
import { Emitter } from '../core/emitter.js';
import { duration, si } from '../core/format.js';
import { upperBound } from '../measure/trigger.js';

const LEFT = 62;
const RIGHT = 10;
const TOP = 16;
const BOTTOM = 24;
const LANE = 15;
const HATCH = 8; // distance of the lines in hatched areas
const MIN_SPAN = 20; // samples
const MAX_LIVE_SPAN = 600; // seconds
export const LOG_FLOOR = 1e-7; // ampere, lower end of the logarithmic axis
export const FLOOR_STRIP = 18; // height of the strip for everything at or below it
const LONG_PRESS_MS = 380;
const WHEEL_STEP = 1.25;

export class Chart extends Emitter {
	recording = null;
	view = { from: 0, to: 1e6 };
	selection = null; // { from, to }
	follow = true;
	tool = 'pan'; // 'pan' | 'select', for devices without a shift key
	yScale = 'linear';
	yLock = null; // { min, max } or null for automatic
	channels = 0; // bit mask of visible logic channels
	overlays = []; // see #drawOverlay
	trigger = null; // { points: sample indices, falling, current, level, position }
	liveView = null; // (span) => first sample to show while following, or undefined
	#canvas;
	#minimap;
	#ctx;
	#miniCtx;
	#cursor = null;
	#pointers = new Map();
	#gesture = null;
	#scheduled = false;
	#size = { width: 0, height: 0 };
	#y = { min: 0, max: 1e-3 };
	#autoY = { min: 0, max: 1e-3 }; // range that shows everything in the window
	#colors = {};
	#flags = []; // where the markers were drawn

	constructor(canvas, minimap) {
		super();
		this.#canvas = canvas;
		this.#minimap = minimap;
		this.#ctx = canvas.getContext('2d');
		this.#miniCtx = minimap.getContext('2d');
		this.readColors();
		new ResizeObserver(() => this.redraw()).observe(canvas);
		new ResizeObserver(() => this.redraw()).observe(minimap);
		this.#listen();
	}

	readColors() {
		const style = getComputedStyle(this.#canvas);
		for (const name of ['trace', 'grid', 'axis', 'text', 'select', 'logic', 'overlay', 'event', 'screen', 'lost', 'trigger', 'floor']) {
			this.#colors[name] = style.getPropertyValue(`--${name}`).trim();
		}
		this.redraw();
	}

	get span() { return this.view.to - this.view.from; }
	get maxSpan() {
		// While following, the window may be longer than the data: it fills up.
		const seconds = this.follow ? MAX_LIVE_SPAN : 10;
		return Math.max(this.recording?.length ?? 0, (this.recording?.sampleRate ?? 1e5) * seconds) * 1.05;
	}

	setRecording(recording, span) {
		this.recording = recording;
		this.selection = null;
		this.overlays = [];
		this.view = { from: 0, to: span };
		this.emit('selection', null);
		this.emit('view', this.view);
		this.redraw();
	}

	/** New samples have arrived. */
	advance() {
		if (this.follow && this.recording) this.#placeLive(this.span);
		this.redraw();
	}

	setFollow(on) {
		if (this.follow === on) return;
		this.follow = on;
		this.emit('follow', on);
		if (on) this.advance();
	}

	setView(from, to, { keepFollow = false } = {}) {
		if (!keepFollow) this.setFollow(false);
		this.#place(from, to - from);
		this.redraw();
	}

	/** Change the visible time, keeping the live edge or the centre in place. */
	setSpan(span) {
		if (this.follow) {
			this.#placeLive(span);
			this.redraw();
		} else {
			const centre = (this.view.from + this.view.to) / 2;
			this.setView(centre - span / 2, centre + span / 2);
		}
	}

	fit() {
		const length = this.recording?.length;
		if (length) this.setView(0, length);
	}

	zoomToSelection() {
		if (!this.selection) return;
		const pad = (this.selection.to - this.selection.from) * 0.08;
		this.setView(this.selection.from - pad, this.selection.to + pad);
	}

	zoom(factor, anchor = (this.view.from + this.view.to) / 2) {
		const span = this.#limitSpan(this.span * factor);
		if (this.follow) return this.setSpan(span);
		const ratio = (anchor - this.view.from) / this.span;
		this.setView(anchor - ratio * span, anchor + (1 - ratio) * span);
	}

	pan(fraction) {
		const d = this.span * fraction;
		this.setView(this.view.from + d, this.view.to + d);
	}

	setSelection(selection) {
		if (selection) {
			const from = Math.max(0, Math.round(Math.min(selection.from, selection.to)));
			const to = Math.min(this.recording?.length ?? 0, Math.round(Math.max(selection.from, selection.to)));
			selection = to > from ? { from, to } : null;
		}
		this.selection = selection;
		this.emit('selection', selection);
		this.redraw();
	}

	setYScale(scale) {
		this.yScale = scale;
		this.yLock = null;
		this.emit('ylock', false);
		this.redraw();
	}

	setYLock(on) {
		this.yLock = on ? { ...this.#y } : null;
		this.emit('ylock', on);
		this.redraw();
	}

	redraw() {
		if (this.#scheduled) return;
		this.#scheduled = true;
		requestAnimationFrame(() => {
			this.#scheduled = false;
			this.#draw();
			this.#drawMinimap();
		});
	}

	#limitSpan(span) { return Math.min(this.maxSpan, Math.max(MIN_SPAN, span)); }

	#placeLive(span) {
		span = this.#limitSpan(span);
		const length = this.recording?.length ?? 0;
		const from = this.liveView?.(span);
		if (from === undefined) this.#place(length - span, span);
		else this.#place(from, span, true);
	}

	/** With `ahead` the window may reach beyond the data, which are still to come. */
	#place(from, span, ahead = false) {
		span = this.#limitSpan(span);
		const length = this.recording?.length ?? 0;
		// Never scroll the data out of sight. A window that is ahead already may
		// stay where it is, so that leaving the live view does not make it jump.
		from = Math.max(0, Math.min(from, ahead ? length : Math.max(length - span, Math.min(length, this.view.from))));
		if (from === this.view.from && from + span === this.view.to) return;
		this.view = { from, to: from + span };
		this.emit('view', this.view);
	}

	// ---- geometry -------------------------------------------------------

	get #plot() {
		const lanes = popcount(this.channels) * LANE;
		return {
			left: LEFT, top: TOP,
			width: Math.max(10, this.#size.width - LEFT - RIGHT),
			height: Math.max(10, this.#size.height - TOP - BOTTOM - lanes - (lanes ? 6 : 0)),
		};
	}

	#toIndex(x) { return this.view.from + ((x - LEFT) / this.#plot.width) * this.span; }
	#toX(index) { return LEFT + ((index - this.view.from) / this.span) * this.#plot.width; }

	#toY(value) {
		const { top, height } = this.#plot;
		const { min, max } = this.#y;
		const f = this.yScale === 'log'
			? logFraction(value, this.#y, height)
			: (value - min) / (max - min);
		return top + height * (1 - f);
	}

	#toValue(y) {
		const { top, height } = this.#plot;
		const { min, max } = this.#y;
		const f = Math.min(1, Math.max(0, 1 - (y - top) / height));
		return this.yScale === 'log' ? logValue(f, this.#y, height) : min + f * (max - min);
	}

	// ---- drawing --------------------------------------------------------

	#prepare(canvas, ctx) {
		const ratio = devicePixelRatio || 1;
		const width = canvas.clientWidth;
		const height = canvas.clientHeight;
		const w = Math.round(width * ratio);
		const h = Math.round(height * ratio);
		if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
		ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
		ctx.clearRect(0, 0, width, height);
		return { width, height };
	}

	#draw() {
		const ctx = this.#ctx;
		this.#size = this.#prepare(this.#canvas, ctx);
		if (!this.#size.width) return;
		const plot = this.#plot;
		const size = Math.max(1, this.span / plot.width);
		const bins = this.recording?.length ? this.recording.bins(this.view.from, this.view.to, size) : null;
		this.#updateYRange(bins);
		ctx.font = '11px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
		this.#drawGrid(ctx, plot);
		if (!bins) return;

		ctx.save();
		ctx.beginPath();
		ctx.rect(plot.left, 0, plot.width, this.#size.height);
		ctx.clip();
		this.#drawLost(ctx, plot, bins);
		this.#drawTrace(ctx, bins);
		ctx.save();
		ctx.beginPath();
		ctx.rect(plot.left, plot.top, plot.width, plot.height); // a zoomed axis cuts them off
		ctx.clip();
		for (const overlay of this.overlays) this.#drawOverlay(ctx, plot, overlay);
		ctx.restore();
		this.#drawTriggers(ctx, plot);
		this.#drawEvents(ctx, plot);
		this.#drawSelection(ctx, plot);
		this.#drawLogic(ctx, plot, bins);
		ctx.restore();
		this.#drawLaneLabels(ctx, plot);
		this.#drawTriggerLevel(ctx, plot);
		this.#drawTriggerPosition(ctx, plot);
		this.#drawCursor(ctx, plot);
	}

	#updateYRange(bins) {
		this.#autoY = this.#automaticY(bins);
		this.#y = this.yLock ?? this.#autoY;
	}

	#automaticY(bins) {
		let min = Infinity;
		let max = -Infinity;
		for (let b = 0; b < (bins?.length ?? 0); b++) {
			if (bins.max[b] > max) max = bins.max[b];
			if (bins.min[b] < min) min = bins.min[b];
		}
		if (this.yScale === 'log') {
			const top = 10 ** Math.ceil(Math.log10(Math.max(max, LOG_FLOOR * 10) * 1.1));
			const bottom = 10 ** Math.floor(Math.log10(Math.max(min, LOG_FLOOR) * 1.0001));
			return { min: Math.min(bottom, top / 100), max: top };
		}
		if (!(max > 0)) max = 1e-6;
		// Whole grid steps keep the axis calm while the data changes.
		const step = niceStep(max * 1.06, 5);
		return { min: min < -0.05 * max ? Math.floor(min / step) * step : 0, max: Math.ceil((max * 1.06) / step) * step };
	}

	#drawGrid(ctx, plot) {
		const c = this.#colors;
		ctx.lineWidth = 1;
		ctx.textBaseline = 'middle';
		ctx.textAlign = 'right';
		const floor = this.yScale === 'log' && reachesFloor(this.#y);
		if (floor) {
			const y = Math.round(this.#toY(LOG_FLOOR));
			ctx.fillStyle = c.floor;
			ctx.fillRect(plot.left, plot.top + plot.height - FLOOR_STRIP, plot.width, FLOOR_STRIP);
			ctx.fillStyle = c.text;
			ctx.fillText('≤100 nA', plot.left - 6, y);
		}
		for (const { value, label } of this.#yTicks()) {
			if (floor && value < LOG_FLOOR * 1.001) {
				// The strip has its own label; only draw its upper border.
				ctx.strokeStyle = c.axis;
				const y = plot.top + plot.height - FLOOR_STRIP + 0.5;
				line(ctx, plot.left, y, plot.left + plot.width, y);
				continue;
			}
			const y = Math.round(this.#toY(value)) + 0.5;
			ctx.strokeStyle = c.grid;
			line(ctx, plot.left, y, plot.left + plot.width, y);
			ctx.fillStyle = c.text;
			ctx.fillText(label, plot.left - 6, y);
		}
		const rate = this.recording?.sampleRate ?? 1e5;
		const step = timeStep(this.span / rate, plot.width / 100);
		ctx.textBaseline = 'top';
		ctx.textAlign = 'center';
		const labelY = this.#size.height - BOTTOM + 7;
		for (let k = Math.ceil(this.view.from / rate / step - 1e-9); k * step * rate <= this.view.to + 1e-6; k++) {
			const x = Math.round(this.#toX(k * step * rate)) + 0.5;
			ctx.strokeStyle = c.grid;
			line(ctx, x, plot.top, x, this.#size.height - BOTTOM);
			if (x < plot.left + 14 || x > plot.left + plot.width - 22) continue;
			ctx.fillStyle = c.text;
			ctx.fillText(timeLabel(k * step, step), x, labelY);
		}
		ctx.strokeStyle = c.axis;
		ctx.strokeRect(plot.left + 0.5, plot.top + 0.5, plot.width - 1, plot.height - 1);
	}

	#yTicks() {
		const { min, max } = this.#y;
		const ticks = [];
		const decades = Math.log10(max / min);
		if (this.yScale === 'log' && decades >= 1) {
			const digits = decades < 2 ? [1, 2, 5] : [1];
			for (let e = Math.floor(Math.log10(min)); e <= Math.log10(max) + 1e-9; e++) {
				for (const digit of digits) {
					const value = digit * 10 ** e;
					if (value >= min * (1 - 1e-9) && value <= max * (1 + 1e-9)) ticks.push({ value, label: tickLabel(value) });
				}
			}
			return ticks;
		}
		const step = niceStep(max - min, Math.max(2, Math.floor(this.#plot.height / 55)));
		for (let k = Math.ceil(min / step - 1e-9); k * step <= max + step * 1e-9; k++) ticks.push({ value: k * step, label: tickLabel(k * step, step, max) });
		return ticks;
	}

	#drawLost(ctx, plot, bins) {
		ctx.fillStyle = this.#colors.lost;
		for (let b = 0; b < bins.length; b++) {
			if (bins.mean[b] === bins.mean[b]) continue;
			const x = this.#toX((bins.first + b) * bins.size);
			ctx.fillRect(x, plot.top, Math.max(1, this.#toX((bins.first + b + 1) * bins.size) - x), plot.height);
		}
	}

	#drawTrace(ctx, bins) {
		const xOf = (b) => this.#toX((bins.first + b + 0.5) * bins.size);
		ctx.save();
		ctx.beginPath();
		const plot = this.#plot;
		ctx.rect(plot.left, plot.top, plot.width, plot.height);
		ctx.clip();
		ctx.strokeStyle = this.#colors.trace;
		if (bins.size > 1.5) {
			// Envelope from minimum to maximum, one column per pixel.
			ctx.globalAlpha = 0.42;
			ctx.lineWidth = 1;
			ctx.beginPath();
			for (let b = 0; b < bins.length; b++) {
				if (bins.mean[b] !== bins.mean[b]) continue;
				const x = xOf(b);
				const top = this.#toY(bins.max[b]);
				ctx.moveTo(x, top);
				ctx.lineTo(x, Math.max(top + 1, this.#toY(bins.min[b])));
			}
			ctx.stroke();
			ctx.globalAlpha = 1;
		}
		ctx.lineWidth = 1.4;
		ctx.lineJoin = 'round';
		ctx.beginPath();
		let pen = false;
		for (let b = 0; b < bins.length; b++) {
			const v = bins.mean[b];
			if (v !== v) { pen = false; continue; }
			if (pen) ctx.lineTo(xOf(b), this.#toY(v));
			else ctx.moveTo(xOf(b), this.#toY(v));
			pen = true;
		}
		ctx.stroke();
		if (this.#plot.width / bins.length > 9) {
			ctx.fillStyle = this.#colors.trace;
			for (let b = 0; b < bins.length; b++) {
				if (bins.mean[b] === bins.mean[b]) ctx.fillRect(xOf(b) - 1.5, this.#toY(bins.mean[b]) - 1.5, 3, 3);
			}
		}
		ctx.restore();
	}

	/**
	 * Overlays of the measurement panels:
	 *   { type: 'line', points: [{ index, value }] }
	 *   { type: 'level', value, label, letter, onDrag(value) }  the last two are optional
	 *   { type: 'delta', places: [{ from, to, low, high }], lines, time }  an arrow between
	 *     two levels with text, at the place that is widest on the screen; with
	 *     `time` also one for its length
	 *   { type: 'areas', areas: [{ from, to, baseFrom, baseTo, levelFrom, levelTo }] }
	 *   { type: 'spans', spans: [{ from, to, group }] }
	 */
	#drawOverlay(ctx, plot, overlay) {
		ctx.strokeStyle = ctx.fillStyle = this.#colors.overlay;
		ctx.lineWidth = 1.5;
		if (overlay.type === 'line') {
			ctx.setLineDash([6, 4]);
			ctx.beginPath();
			overlay.points.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](this.#toX(p.index), this.#toY(p.value)));
			ctx.stroke();
		} else if (overlay.type === 'areas') {
			this.#drawAreas(ctx, plot, overlay.areas);
		} else if (overlay.type === 'delta') {
			this.#drawDelta(ctx, plot, overlay);
		} else if (overlay.type === 'level') {
			this.#drawLevel(ctx, plot, overlay);
		} else if (overlay.type === 'spans') {
			for (const s of overlay.spans) {
				if (s.to < this.view.from || s.from > this.view.to) continue;
				const x = this.#toX(s.from);
				// One height per group makes the kinds of events distinguishable.
				ctx.fillRect(x, plot.top + 3 + (s.group ?? 4) * 5, Math.max(2, this.#toX(s.to) - x), 3);
			}
		}
		ctx.setLineDash([]);
	}

	// Arrow heads at the bottom of the plot, and a line for the current point.
	#drawTriggers(ctx, plot) {
		if (!this.trigger) return;
		const { points, falling, current } = this.trigger;
		const bottom = plot.top + plot.height;
		ctx.fillStyle = ctx.strokeStyle = this.#colors.trigger;
		let last = -Infinity;
		for (let k = upperBound(points, this.view.from - 1); k < points.length && points[k] <= this.view.to; k++) {
			const x = this.#toX(points[k]);
			if (x - last < 2) continue;
			last = x;
			ctx.beginPath();
			// Arrow up for a rising edge, down for a falling one
			const [tip, base] = falling[k] ? [bottom - 1, bottom - 8] : [bottom - 8, bottom - 1];
			ctx.moveTo(x, tip);
			ctx.lineTo(x - 4, base);
			ctx.lineTo(x + 4, base);
			ctx.fill();
		}
		if (current !== null) {
			ctx.lineWidth = 1;
			ctx.setLineDash([4, 3]);
			line(ctx, this.#toX(current), plot.top, this.#toX(current), bottom);
			ctx.setLineDash([]);
		}
	}

	// ---- levels that can be dragged: the trigger has its handle on the left
	// axis, levels of the measurement panels have theirs at the right edge.

	#handles(plot) {
		const list = [];
		if (this.trigger && this.trigger.level !== null) {
			list.push({ side: 'left', letter: 'T', color: this.#colors.trigger, value: this.trigger.level, drag: (value) => this.emit('triggerlevel', value) });
		}
		for (const overlay of this.overlays) {
			if (overlay.type !== 'level' || !overlay.onDrag) continue;
			list.push({ side: 'right', letter: overlay.letter, color: this.#colors.overlay, value: overlay.value, drag: (value) => {
				// Follow the pointer at once; the panel needs longer to analyse. It may
				// have replaced the overlay since the drag began, so look it up again.
				const current = this.overlays.find((o) => o.type === 'level' && o.letter === overlay.letter);
				if (current) current.value = value;
				overlay.onDrag(value);
				this.redraw();
			} });
		}
		// Outside of the axis a handle stays reachable at the border.
		for (const h of list) h.y = Math.min(plot.top + plot.height, Math.max(plot.top, this.#toY(h.value)));
		return list;
	}

	// Where trigger points are shown: a handle at the upper edge of the plot.
	#positionX(plot) { return this.trigger ? plot.left + this.trigger.position * plot.width : null; }

	#drawTriggerPosition(ctx, plot) {
		const x = this.#positionX(plot);
		if (x === null) return;
		const y = plot.top + 1;
		ctx.fillStyle = this.#colors.trigger;
		ctx.beginPath();
		ctx.moveTo(x - 6, y);
		ctx.lineTo(x + 6, y);
		ctx.lineTo(x + 6, y + 12);
		ctx.lineTo(x, y + 18);
		ctx.lineTo(x - 6, y + 12);
		ctx.fill();
		ctx.fillStyle = this.#colors.screen;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.fillText('T', x, y + 7);
	}

	#onPosition(p, pointerType) {
		const plot = this.#plot;
		const x = this.#positionX(plot);
		const [reach, below] = pointerType === 'mouse' ? [8, 20] : [22, 36];
		return x !== null && Math.abs(p.x - x) <= reach && p.y > plot.top && p.y < plot.top + below;
	}

	#drawHandle(ctx, plot, handle) {
		const left = handle.side === 'left';
		const tip = left ? plot.left + 1 : plot.left + plot.width - 1;
		const back = left ? -1 : 1;
		// The left one points from the axis into the plot, the right one lies inside.
		const at = (d) => (left ? tip + back * d : tip - 21 + d);
		ctx.fillStyle = handle.color;
		ctx.beginPath();
		ctx.moveTo(at(0), handle.y);
		ctx.lineTo(at(10), handle.y - 6);
		ctx.lineTo(at(21), handle.y - 6);
		ctx.lineTo(at(21), handle.y + 6);
		ctx.lineTo(at(10), handle.y + 6);
		ctx.fill();
		ctx.fillStyle = this.#colors.screen;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.fillText(handle.letter, at(15), handle.y + 0.5);
	}

	#drawTriggerLevel(ctx, plot) {
		const handle = this.#handles(plot).find((h) => h.side === 'left');
		if (!handle) return;
		ctx.strokeStyle = handle.color;
		ctx.lineWidth = 1;
		ctx.setLineDash([1, 4]);
		line(ctx, plot.left, handle.y, plot.left + plot.width, handle.y);
		ctx.setLineDash([]);
		this.#drawHandle(ctx, plot, handle);
	}

	#drawLevel(ctx, plot, overlay) {
		const y = this.#toY(overlay.value);
		const inside = y > plot.top && y < plot.top + plot.height;
		if (inside) {
			ctx.setLineDash([2, 4]);
			line(ctx, plot.left, y, plot.left + plot.width, y);
			ctx.setLineDash([]);
			ctx.textAlign = 'right';
			ctx.textBaseline = 'bottom';
			ctx.fillText(overlay.label, plot.left + plot.width - (overlay.onDrag ? 28 : 4), y - 2);
		}
		const handle = this.#handles(plot).find((h) => h.side === 'right' && h.letter === overlay.letter);
		if (handle) this.#drawHandle(ctx, plot, handle);
	}

	#handleAt(p, pointerType) {
		const plot = this.#plot;
		const reach = pointerType === 'mouse' ? 9 : 22;
		const width = pointerType === 'mouse' ? 24 : 36;
		return this.#handles(plot).find((h) =>
			Math.abs(p.y - h.y) < reach && (h.side === 'left' ? p.x < LEFT + 4 : p.x > plot.left + plot.width - width)) ?? null;
	}

	// Hatched areas between a base line and a level, with a solid line at the level.
	#drawAreas(ctx, plot, areas) {
		const shapes = new Path2D();
		const outline = new Path2D();
		for (const a of areas) {
			if (a.to < this.view.from || a.from > this.view.to) continue;
			const x0 = this.#toX(a.from);
			const x1 = Math.max(x0 + 1, this.#toX(a.to));
			const corners = [[x0, a.baseFrom], [x0, a.levelFrom], [x1, a.levelTo], [x1, a.baseTo]].map(([x, v]) => [x, this.#toY(v)]);
			for (const path of [shapes, outline]) corners.forEach(([x, y], k) => path[k ? 'lineTo' : 'moveTo'](x, y));
			shapes.closePath();
		}
		ctx.save();
		ctx.beginPath();
		ctx.rect(plot.left, plot.top, plot.width, plot.height);
		ctx.clip();
		ctx.stroke(outline);
		ctx.globalAlpha = 0.12;
		ctx.fill(shapes);
		ctx.clip(shapes);
		ctx.globalAlpha = 0.45;
		ctx.lineWidth = 1;
		ctx.beginPath();
		for (let d = 0; d < plot.width + plot.height; d += HATCH) {
			ctx.moveTo(plot.left + d, plot.top);
			ctx.lineTo(plot.left + d - plot.height, plot.top + plot.height);
		}
		ctx.stroke();
		ctx.restore();
	}

	#drawDelta(ctx, plot, { places, lines, time }) {
		const right = plot.left + plot.width;
		const bottom = plot.top + plot.height;
		let best = null;
		for (const place of places) {
			if (place.to < this.view.from || place.from > this.view.to) continue;
			const x0 = Math.max(plot.left, this.#toX(place.from));
			const x1 = Math.min(right, this.#toX(place.to));
			if (!best || x1 - x0 > best.x1 - best.x0) best = { x0, x1, place };
		}
		if (!best) return;
		const { x0, x1, place } = best;
		const low = this.#toY(place.low);
		const high = this.#toY(place.high);
		const color = ctx.fillStyle;
		ctx.save();
		ctx.setLineDash([]);
		ctx.lineWidth = 1.5;
		ctx.font = '600 13px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
		const measure = (list) => ({ width: Math.max(...list.map((t) => ctx.measureText(t).width)) + 12, height: list.length * 16 + 6 });
		const label = (list, { left, top, width, height }) => {
			ctx.fillStyle = this.#colors.screen;
			ctx.globalAlpha = 0.85;
			ctx.fillRect(left, top, width, height);
			ctx.globalAlpha = 1;
			ctx.fillStyle = color;
			ctx.textAlign = 'left';
			ctx.textBaseline = 'middle';
			list.forEach((t, i) => ctx.fillText(t, left + 6, top + 11.5 + i * 16));
		};

		// Height: within the pulse if the text has room there, otherwise beside it
		const box = measure(lines);
		const needed = box.width + 9;
		const x = Math.round(x1 - x0 >= needed + 16 ? (x0 + x1 - needed) / 2 : x1 + 14 < right ? x1 + 14 : x0 - 14) + 0.5;
		if (x < x0 || x > x1) for (const y of [low, high]) line(ctx, x < x0 ? x - 5 : x1, y, x < x0 ? x0 : x + 5, y);
		arrow(ctx, x, low, x, high);
		box.left = x + needed < right ? x + 9 : x - needed;
		// Half of the arrow may be cut off by a zoomed axis.
		const limit = (y) => Math.min(bottom, Math.max(plot.top, y));
		box.top = Math.min(bottom - box.height - 2, Math.max(plot.top + 2, (limit(low) + limit(high)) / 2 - box.height / 2));

		// Length: at the base, on the side without the pulse, where the signal is
		// only a flat line. A base load near zero leaves no room there; then inside
		// of the pulse, or beyond its level if that is too small.
		if (time) {
			const text = [duration((place.to - place.from) / this.recording.sampleRate)];
			const size = measure(text);
			const pulse = high < low ? -1 : 1; // direction on the screen
			const room = size.height + 19;
			const fits = pulse < 0 ? low + room < bottom - 18 : low - room > plot.top;
			const inside = x1 - x0 >= size.width + 8 && Math.abs(low - high) > box.height + 2 * room;
			const [y, side] = fits ? [low - pulse * 14, -pulse]
				: inside ? [Math.min(low + pulse * 12, bottom - 28), pulse] // above the text of the selection
				: [Math.min(bottom - room, Math.max(plot.top + room - 9, high + pulse * 14)), pulse];
			arrow(ctx, x0, y, x1, y);
			const left = Math.min(right - size.width - 2, Math.max(plot.left + 2, (x0 + x1 - size.width) / 2));
			let top = side < 0 ? y - size.height - 5 : y + 5;
			const meets = left < box.left + box.width && left + size.width > box.left && top < box.top + box.height && top + size.height > box.top;
			if (meets) top = side < 0 ? Math.max(plot.top, box.top - size.height - 2) : Math.min(bottom - size.height, box.top + box.height + 2);
			label(text, { ...size, left, top });
		}
		label(lines, box);
		ctx.restore();
	}

	// Markers have a filled flag, which can be dragged and clicked. Changes of
	// voltage and output are facts: a small tick at the upper edge with a label,
	// and a line across the plot only while the mouse points at it.
	#drawEvents(ctx, plot) {
		ctx.textAlign = 'left';
		ctx.textBaseline = 'top';
		ctx.lineWidth = 1;
		ctx.fillStyle = ctx.strokeStyle = this.#colors.event;
		this.#flags = [];
		const markers = [];
		const facts = [];
		for (const event of [...this.recording.events].sort((a, b) => a.index - b.index)) {
			if (event.index > this.view.to) continue;
			const x = Math.min(Math.round(this.#toX(event.index)), plot.left + plot.width - 1) + 0.5;
			if (x < plot.left - 200) continue;
			(event.type === 'marker' ? markers : facts).push({ event, x });
		}
		const taken = [];
		let free = -Infinity;
		for (const { event, x } of markers) {
			ctx.setLineDash([3, 3]);
			line(ctx, x, 2, x, plot.top + plot.height);
			ctx.setLineDash([]);
			const width = ctx.measureText(event.label).width + 8;
			// To the left of the line where the plot ends, e.g. for the last sample
			const start = x + width > plot.left + plot.width ? x - width : x;
			let left = x - 3;
			let right = x + 6;
			if (start > free) {
				left = Math.min(left, start);
				right = Math.max(right, start + width);
				free = start + width + 2;
				ctx.fillRect(start, 0, width, TOP - 1);
				ctx.fillStyle = this.#colors.screen;
				ctx.fillText(event.label, start + 4, 2);
				ctx.fillStyle = this.#colors.event;
			}
			taken.push({ left, right });
			this.#flags.push({ event, left, right });
		}

		const cursor = this.#gesture ? null : this.#cursor;
		const pointed = cursor && cursor.y < TOP + 10
			? facts.filter((f) => Math.abs(f.x - cursor.x) < 6).sort((a, b) => Math.abs(a.x - cursor.x) - Math.abs(b.x - cursor.x))[0]
			: null;
		facts.forEach((fact, k) => {
			line(ctx, fact.x, 3, fact.x, plot.top + 5);
			// Of several close changes the last one counts
			const right = fact.x + ctx.measureText(fact.event.label).width + 8;
			const covered = facts[k + 1]?.x < right || taken.some((t) => t.left < right && t.right > fact.x);
			if (!covered && fact !== pointed && !(pointed?.x < right && pointed.x > fact.x - 100)) ctx.fillText(fact.event.label, fact.x + 4, 2);
		});
		if (!pointed) return;
		ctx.setLineDash([3, 3]);
		line(ctx, pointed.x, 3, pointed.x, plot.top + plot.height);
		ctx.setLineDash([]);
		const width = ctx.measureText(pointed.event.label).width;
		const left = Math.min(pointed.x + 1, plot.left + plot.width - width - 8);
		ctx.fillStyle = this.#colors.screen;
		ctx.fillRect(left, 0, width + 8, TOP - 1);
		ctx.fillStyle = this.#colors.event;
		ctx.fillText(pointed.event.label, left + 3, 2);
	}

	#flagAt(p, pointerType) {
		const extra = pointerType === 'mouse' ? 0 : 10;
		if (p.y > TOP + extra) return null;
		return this.#flags.findLast((f) => p.x >= f.left - extra && p.x <= f.right + extra)?.event ?? null;
	}

	#drawSelection(ctx, plot) {
		if (!this.selection) return;
		const a = this.#toX(this.selection.from);
		const b = this.#toX(this.selection.to);
		const bottom = this.#size.height - BOTTOM;
		ctx.fillStyle = this.#colors.select;
		ctx.globalAlpha = 0.16;
		ctx.fillRect(a, plot.top, b - a, bottom - plot.top);
		ctx.globalAlpha = 1;
		for (const x of [a, b]) {
			ctx.fillRect(x - 0.75, plot.top, 1.5, bottom - plot.top);
			ctx.fillRect(x - 3, plot.top + plot.height / 2 - 12, 6, 24);
		}
		const text = duration((this.selection.to - this.selection.from) / this.recording.sampleRate);
		const middle = (Math.max(a, plot.left) + Math.min(b, plot.left + plot.width)) / 2;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'bottom';
		if (b > plot.left && a < plot.left + plot.width) ctx.fillText(text, middle, plot.top + plot.height - 5);
	}

	#drawLogic(ctx, plot, bins) {
		if (!this.channels) return;
		ctx.strokeStyle = ctx.fillStyle = this.#colors.logic;
		ctx.lineWidth = 1.2;
		let lane = 0;
		for (let n = 0; n < 8; n++) {
			if (!((this.channels >> n) & 1)) continue;
			const top = plot.top + plot.height + 6 + lane++ * LANE;
			const high = top + 2.5;
			const low = top + LANE - 3.5;
			ctx.beginPath();
			let previous = null;
			for (let b = 0; b < bins.length; b++) {
				const h = (bins.high[b] >> n) & 1;
				const l = (bins.low[b] >> n) & 1;
				const x = this.#toX((bins.first + b) * bins.size);
				if (!h && !l) { previous = null; continue; }
				const next = this.#toX((bins.first + b + 1) * bins.size);
				if (h && l) {
					ctx.moveTo((x + next) / 2, high);
					ctx.lineTo((x + next) / 2, low);
					previous = null;
					continue;
				}
				const y = h ? high : low;
				if (previous === null) ctx.moveTo(x, y);
				else if (previous !== y) ctx.lineTo(x, y);
				ctx.lineTo(next, y);
				previous = y;
			}
			ctx.stroke();
		}
	}

	#drawLaneLabels(ctx, plot) {
		if (!this.channels) return;
		ctx.fillStyle = this.#colors.logic;
		ctx.textAlign = 'right';
		ctx.textBaseline = 'middle';
		let lane = 0;
		for (let n = 0; n < 8; n++) {
			if ((this.channels >> n) & 1) ctx.fillText(`D${n}`, plot.left - 6, plot.top + plot.height + 6 + lane++ * LANE + LANE / 2);
		}
	}

	#drawCursor(ctx, plot) {
		if (!this.#cursor || this.#gesture) return;
		const { x } = this.#cursor;
		if (x < plot.left || x > plot.left + plot.width) return;
		const index = this.#toIndex(x);
		const size = Math.max(1, this.span / plot.width);
		const s = this.recording.stats(Math.floor(index), Math.floor(index) + Math.max(1, Math.round(size)));
		if (!s) return;
		ctx.strokeStyle = this.#colors.text;
		ctx.globalAlpha = 0.6;
		line(ctx, Math.round(x) + 0.5, plot.top, Math.round(x) + 0.5, this.#size.height - BOTTOM);
		ctx.globalAlpha = 1;
		const time = Math.floor(index) / this.recording.sampleRate;
		const text = [`${si(s.mean, 'A')}`, time < 60 ? `${time.toFixed(5)} s` : duration(time)];
		if (size > 1.5) text.splice(1, 0, `max ${si(s.max, 'A')}`);
		const width = Math.max(...text.map((t) => ctx.measureText(t).width)) + 14;
		const left = x + 12 + width > plot.left + plot.width ? x - 12 - width : x + 12;
		const top = Math.min(Math.max(plot.top + 4, this.#cursor.y - 30), plot.top + plot.height - text.length * 14 - 12);
		ctx.fillStyle = this.#colors.screen;
		ctx.strokeStyle = this.#colors.axis;
		ctx.beginPath();
		ctx.rect(left, top, width, text.length * 14 + 8);
		ctx.fill();
		ctx.stroke();
		ctx.fillStyle = this.#colors.text;
		ctx.textAlign = 'left';
		ctx.textBaseline = 'top';
		text.forEach((t, i) => ctx.fillText(t, left + 7, top + 5 + i * 14));
	}

	#drawMinimap() {
		const ctx = this.#miniCtx;
		const { width, height } = this.#prepare(this.#minimap, ctx);
		const length = this.recording?.length;
		if (!length || !width) return;
		const inner = width - LEFT - RIGHT;
		const total = Math.max(length, this.view.to);
		const x = (index) => LEFT + (index / total) * inner;
		const bins = this.recording.bins(0, length, Math.max(1, total / inner));
		let max = 1e-6;
		for (const v of bins.max) if (v > max) max = v;
		const y = (v) => {
			const f = this.yScale === 'log' ? Math.log10(Math.max(v, LOG_FLOOR) / LOG_FLOOR) / Math.log10(max / LOG_FLOOR) : v / max;
			return height - 2 - Math.max(0, f) * (height - 5);
		};
		ctx.strokeStyle = this.#colors.trace;
		ctx.globalAlpha = 0.75;
		ctx.lineWidth = 1;
		ctx.beginPath();
		for (let b = 0; b < bins.length; b++) {
			if (bins.max[b] !== bins.max[b]) continue;
			const px = x((bins.first + b + 0.5) * bins.size);
			ctx.moveTo(px, y(bins.max[b]) - 0.5);
			ctx.lineTo(px, y(bins.min[b]) + 0.5);
		}
		ctx.stroke();
		ctx.globalAlpha = 1;
		if (this.selection) {
			ctx.fillStyle = this.#colors.select;
			ctx.globalAlpha = 0.45;
			ctx.fillRect(x(this.selection.from), 0, Math.max(1.5, x(this.selection.to) - x(this.selection.from)), height);
			ctx.globalAlpha = 1;
		}
		const a = x(this.view.from);
		const b = x(Math.min(total, this.view.to));
		ctx.fillStyle = this.#colors.screen;
		ctx.globalAlpha = 0.62;
		ctx.fillRect(LEFT, 0, a - LEFT, height);
		ctx.fillRect(b, 0, LEFT + inner - b, height);
		ctx.globalAlpha = 1;
		ctx.strokeStyle = this.#colors.text;
		const w = Math.max(4, b - a);
		ctx.strokeRect(Math.min(a, LEFT + inner - w) + 0.5, 0.5, w - 1, height - 1);
	}

	// ---- interaction ----------------------------------------------------

	#listen() {
		const canvas = this.#canvas;
		canvas.addEventListener('pointerdown', (e) => this.#down(e));
		canvas.addEventListener('pointermove', (e) => this.#move(e));
		canvas.addEventListener('pointerup', (e) => this.#up(e));
		canvas.addEventListener('pointercancel', (e) => this.#up(e, true));
		canvas.addEventListener('pointerleave', () => { this.#cursor = null; this.redraw(); });
		// Keep the browser from scrolling the page or pasting with the middle button.
		for (const type of ['mousedown', 'auxclick']) canvas.addEventListener(type, (e) => { if (e.button === 1) e.preventDefault(); });
		canvas.addEventListener('contextmenu', (e) => { if (this.#gesture) e.preventDefault(); });
		canvas.addEventListener('dblclick', (e) => {
			if (this.#onAxis(this.#position(e))) this.setYLock(false);
			else if (this.selection) this.zoomToSelection();
			else this.fit();
		});
		// The page scrolls when a finger moves up or down, except on the axis.
		canvas.addEventListener('touchstart', (e) => {
			const { left } = canvas.getBoundingClientRect();
			if ([...e.touches].every((t) => t.clientX - left < LEFT)) e.preventDefault();
		}, { passive: false });
		canvas.addEventListener('wheel', (e) => this.#wheel(e), { passive: false });

		let dragging = null;
		const jump = (e) => {
			const box = this.#minimap.getBoundingClientRect();
			const total = Math.max(this.recording.length, this.view.to);
			const index = ((e.clientX - box.left - LEFT) / (box.width - LEFT - RIGHT)) * total;
			if (dragging === null) dragging = index > this.view.from && index < this.view.to ? index - this.view.from : this.span / 2;
			this.setView(index - dragging, index - dragging + this.span);
		};
		this.#minimap.addEventListener('pointerdown', (e) => {
			if (!this.recording?.length) return;
			this.#minimap.setPointerCapture(e.pointerId);
			dragging = null;
			jump(e);
		});
		this.#minimap.addEventListener('pointermove', (e) => { if (dragging !== null) jump(e); });
		for (const type of ['pointerup', 'pointercancel']) this.#minimap.addEventListener(type, () => { dragging = null; });
	}

	#position(e) {
		const box = this.#canvas.getBoundingClientRect();
		return { x: e.clientX - box.left, y: e.clientY - box.top };
	}

	#onAxis(p) { return p.x < LEFT; }

	#down(e) {
		if (!this.recording?.length || (e.pointerType === 'mouse' && e.button > 1)) return;
		const p = this.#position(e);
		try { this.#canvas.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
		this.#pointers.set(e.pointerId, p);
		if (this.#pointers.size === 2) {
			clearTimeout(this.#gesture?.timer);
			const [a, b] = [...this.#pointers.values()];
			if (this.#onAxis(a) && this.#onAxis(b)) {
				this.#gesture = { type: 'pinchY', upper: this.#scaledAt(Math.min(a.y, b.y)), lower: this.#scaledAt(Math.max(a.y, b.y)) };
				return;
			}
			this.#gesture = { type: 'pinch', left: this.#toIndex(Math.min(a.x, b.x)), right: this.#toIndex(Math.max(a.x, b.x)) };
			return;
		}
		if (this.#pointers.size > 2) return;
		const edge = this.#edgeAt(p.x, e.pointerType === 'mouse' ? 6 : 16);
		const flag = this.#flagAt(p, e.pointerType);
		const handle = this.#handleAt(p, e.pointerType);
		if (this.#onAxis(p) && !flag && !edge && (!handle || e.button === 1)) {
			this.#gesture = { type: 'panY', start: p, range: this.#scaled(this.#y), moved: false };
		} else if (e.pointerType === 'mouse' && e.button === 1) {
			// The middle button always scrolls, whatever is below and in every mode.
			this.#gesture = { type: 'pan', middle: true, start: p, view: { ...this.view }, moved: false };
		} else if (this.#onPosition(p, e.pointerType)) {
			this.#gesture = { type: 'position', start: p, moved: false };
		} else if (flag) {
			this.#gesture = { type: 'marker', event: flag, index: flag.index, start: p, moved: false };
		} else if (handle) {
			this.#gesture = { type: 'level', drag: handle.drag, start: p, moved: false };
		} else if (edge) {
			this.#gesture = { type: 'select', anchor: edge === 'from' ? this.selection.to : this.selection.from, moved: true };
		} else if (e.shiftKey || this.tool === 'select') {
			this.#gesture = { type: 'select', anchor: this.#toIndex(p.x), start: p, moved: false };
		} else {
			this.#gesture = { type: 'pan', start: p, view: { ...this.view }, moved: false };
			if (e.pointerType !== 'mouse') {
				this.#gesture.timer = setTimeout(() => {
					if (this.#gesture?.type !== 'pan' || this.#gesture.moved) return;
					navigator.vibrate?.(15);
					this.#gesture = { type: 'select', anchor: this.#toIndex(p.x), start: p, moved: false };
				}, LONG_PRESS_MS);
			}
		}
	}

	#move(e) {
		const p = this.#position(e);
		this.#cursor = e.pointerType === 'mouse' ? p : null;
		if (this.#pointers.has(e.pointerId)) this.#pointers.set(e.pointerId, p);
		const g = this.#gesture;
		if (!g) {
			this.#canvas.style.cursor = this.#onPosition(p, 'mouse') ? 'ew-resize' : this.#handleAt(p, 'mouse') ? 'ns-resize' : this.#flagAt(p, 'mouse') ? 'pointer' : this.#edgeAt(p.x, 6) ? 'ew-resize' : this.#onAxis(p) ? 'ns-resize' : e.shiftKey || this.tool === 'select' ? 'crosshair' : 'grab';
			this.redraw();
			return;
		}
		if (g.type === 'pinch') {
			if (this.#pointers.size < 2) return;
			const xs = [...this.#pointers.values()].map((q) => q.x).sort((a, b) => a - b);
			const distance = Math.max(20, xs.at(-1) - xs[0]);
			const span = this.#limitSpan(((g.right - g.left) / distance) * this.#plot.width);
			const centre = (g.left + g.right) / 2;
			const at = ((xs[0] + xs.at(-1)) / 2 - LEFT) / this.#plot.width;
			this.setView(centre - at * span, centre + (1 - at) * span);
			return;
		}
		if (g.type === 'pinchY') {
			if (this.#pointers.size < 2) return;
			const ys = [...this.#pointers.values()].map((q) => q.y).sort((a, b) => a - b);
			const { top, height } = this.#plot;
			const size = ((g.upper - g.lower) / Math.max(20, ys.at(-1) - ys[0])) * height;
			const at = 1 - ((ys[0] + ys.at(-1)) / 2 - top) / height;
			this.#setY((g.upper + g.lower) / 2 - at * size, size);
			return;
		}
		if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < 4) return;
		g.moved = true;
		clearTimeout(g.timer);
		if (g.type === 'marker') {
			const index = Math.round(g.index + ((p.x - g.start.x) / this.#plot.width) * this.span);
			g.event.index = Math.min(this.recording.length, Math.max(0, index));
			this.redraw();
		} else if (g.type === 'level') {
			g.drag(this.#toValue(p.y));
		} else if (g.type === 'position') {
			this.emit('triggerposition', (p.x - LEFT) / this.#plot.width);
		} else if (g.type === 'panY') {
			const size = g.range.hi - g.range.lo;
			this.#setY(g.range.lo + ((p.y - g.start.y) / this.#plot.height) * size, size);
		} else if (g.type === 'pan') {
			this.#canvas.style.cursor = 'grabbing';
			const d = ((g.start.x - p.x) / this.#plot.width) * (g.view.to - g.view.from);
			this.setView(g.view.from + d, g.view.to + d);
		} else {
			this.setSelection({ from: g.anchor, to: this.#toIndex(p.x) });
		}
	}

	#up(e, cancelled = false) {
		this.#pointers.delete(e.pointerId);
		const g = this.#gesture;
		if (!g) return;
		clearTimeout(g.timer);
		if (g.type === 'pinch' || g.type === 'pinchY') {
			// Wait until both fingers are up; the remaining one must not pan.
			if (this.#pointers.size === 0) this.#gesture = null;
			return;
		}
		this.#gesture = null;
		if (g.type === 'marker') {
			if (g.moved) this.emit('markermoved', g.event);
			else if (!cancelled) this.emit('marker', g.event);
			this.redraw();
			return;
		}
		if (!g.moved && !cancelled && this.selection && g.type !== 'level' && g.type !== 'position' && g.type !== 'panY' && !g.middle) {
			const index = this.#toIndex(this.#position(e).x);
			if (index < this.selection.from || index > this.selection.to) this.setSelection(null);
		}
		this.redraw();
	}

	#edgeAt(x, tolerance) {
		if (!this.selection) return null;
		const a = Math.abs(x - this.#toX(this.selection.from));
		const b = Math.abs(x - this.#toX(this.selection.to));
		if (Math.min(a, b) > tolerance) return null;
		return a < b ? 'from' : 'to';
	}

	#wheel(e) {
		if (!this.recording?.length) return;
		e.preventDefault();
		const p = this.#position(e);
		// Mouse wheels report large steps, track pads many small ones.
		const zoomFactor = (delta) => (Math.abs(delta) >= 50 || e.deltaMode !== 0 ? (delta < 0 ? 1 / WHEEL_STEP : WHEEL_STEP) : 1.01 ** delta);
		if (e.altKey || this.#onAxis(p)) {
			// Some systems turn the wheel sideways while Alt is pressed.
			const delta = e.deltaY || (e.altKey ? e.deltaX : 0);
			if (delta) this.#zoomY(zoomFactor(delta), p.y);
			return;
		}
		// Horizontal movement, from a track pad or a tilting wheel, scrolls.
		if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !e.ctrlKey && !e.shiftKey) {
			const d = (e.deltaX / this.#plot.width) * this.span;
			this.setView(this.view.from + d, this.view.to + d);
			return;
		}
		const delta = e.deltaY || e.deltaX;
		if (!delta) return;
		this.zoom(zoomFactor(delta), this.#toIndex(Math.min(Math.max(p.x, LEFT), LEFT + this.#plot.width)));
	}

	// ---- current axis ----------------------------------------------------
	//
	// Zooming and moving the axis works on its own scale, so a logarithmic axis
	// is handled in decades. Any own range locks the axis; one that shows all of
	// the automatic range returns to it.

	#scaled(range) {
		return this.yScale === 'log' ? { lo: Math.log10(range.min), hi: Math.log10(range.max) } : { lo: range.min, hi: range.max };
	}

	#scaledAt(y) { return this.yScale === 'log' ? Math.log10(this.#toValue(y)) : this.#toValue(y); }

	/** Show [lo, lo + size) as far as possible within the automatic range. */
	#setY(lo, size) {
		const auto = this.#scaled(this.#autoY);
		const now = this.#scaled(this.#y);
		// An axis that was locked earlier may lie outside of the present data.
		const limit = { lo: Math.min(auto.lo, now.lo), hi: Math.max(auto.hi, now.hi) };
		const smallest = this.yScale === 'log' ? 0.05 : Math.max(1e-9, Math.max(Math.abs(auto.lo), Math.abs(auto.hi)) / 2000);
		size = Math.min(limit.hi - limit.lo, Math.max(smallest, size));
		lo = Math.min(limit.hi - size, Math.max(limit.lo, lo));
		const slack = size * 1e-6;
		if (lo <= auto.lo + slack && lo + size >= auto.hi - slack) {
			this.yLock = null;
			this.#y = this.#autoY;
		} else {
			this.yLock = this.yScale === 'log' ? { min: 10 ** lo, max: 10 ** (lo + size) } : { min: lo, max: lo + size };
			this.#y = this.yLock; // the next event may come before the next frame
		}
		this.emit('ylock', !!this.yLock);
		this.redraw();
	}

	#zoomY(factor, y) {
		const { lo, hi } = this.#scaled(this.#y);
		const at = this.#scaledAt(y);
		this.#setY(at - (at - lo) * factor, (hi - lo) * factor);
	}
}

// ---- logarithmic axis -------------------------------------------------
//
// A logarithm has no place for zero and negative readings, which are normal
// near zero because of noise and offset. They must not look like a value on
// the axis, so an axis that ends at LOG_FLOOR has a separate strip below it
// where everything at or below the floor is drawn at one height.

const reachesFloor = (axis) => axis.min <= LOG_FLOOR * 1.001;

/** Height of a value as a fraction of the plot, 0 at the bottom. */
export function logFraction(value, axis, height) {
	const strip = reachesFloor(axis) ? FLOOR_STRIP / height : 0;
	if (strip && !(value > LOG_FLOOR)) return strip / 2;
	const f = Math.log10(Math.max(value, LOG_FLOOR) / axis.min) / Math.log10(axis.max / axis.min);
	return strip + f * (1 - strip);
}

/** Inverse of logFraction; the strip counts as the floor. */
export function logValue(fraction, axis, height) {
	const strip = reachesFloor(axis) ? FLOOR_STRIP / height : 0;
	const f = Math.max(0, (fraction - strip) / (1 - strip));
	return axis.min * (axis.max / axis.min) ** f;
}

/** Horizontal or vertical line with a head at both ends. */
function arrow(ctx, x0, y0, x1, y1) {
	line(ctx, x0, y0, x1, y1);
	const length = Math.hypot(x1 - x0, y1 - y0);
	if (length < 3) return;
	const head = Math.min(6, length / 3);
	const [dx, dy] = [(x1 - x0) / length, (y1 - y0) / length];
	for (const [x, y, d] of [[x0, y0, head], [x1, y1, -head]]) {
		ctx.beginPath();
		ctx.moveTo(x, y);
		ctx.lineTo(x + dx * d - dy * 4, y + dy * d + dx * 4);
		ctx.lineTo(x + dx * d + dy * 4, y + dy * d - dx * 4);
		ctx.fill();
	}
}

function line(ctx, x0, y0, x1, y1) {
	ctx.beginPath();
	ctx.moveTo(x0, y0);
	ctx.lineTo(x1, y1);
	ctx.stroke();
}

function popcount(v) {
	let n = 0;
	for (; v; v &= v - 1) n++;
	return n;
}

export function niceStep(range, count) {
	const raw = range / count;
	const magnitude = 10 ** Math.floor(Math.log10(raw));
	const f = raw / magnitude;
	return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * magnitude;
}

const LONG_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400];

export function timeStep(seconds, count) {
	const raw = seconds / Math.max(1, count);
	return raw <= 1 ? niceStep(seconds, Math.max(1, count)) : (LONG_STEPS.find((s) => s >= raw) ?? Math.ceil(raw / 86400) * 86400);
}

/** Axis label with just enough digits to tell neighbouring ticks apart. */
export function timeLabel(seconds, step) {
	const digits = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
	if (seconds < 60) {
		if (digits > 3 && seconds < 1) return `${(seconds * 1000).toFixed(digits - 3)} ms`;
		return `${seconds.toFixed(digits)} s`;
	}
	const whole = Math.floor(seconds + 1e-9);
	const h = Math.floor(whole / 3600);
	const m = Math.floor((whole % 3600) / 60);
	const rest = (seconds - h * 3600 - m * 60).toFixed(digits).padStart(digits ? digits + 3 : 2, '0');
	return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

// With `step` and `max` all labels of the axis share one unit and have the
// digits that tell them apart; without, the value stands for itself.
function tickLabel(value, step, max = value) {
	if (Math.abs(value) < (step ?? 0) * 1e-6) return '0';
	const [factor, unit] = [[1, 'A'], [1e-3, 'mA'], [1e-6, 'µA'], [1e-9, 'nA']].find(([f]) => Math.abs(max) >= f * 0.9995) ?? [1e-9, 'nA'];
	if (!step) return `${Number((value / factor).toPrecision(4))} ${unit}`;
	const number = (value / factor).toFixed(Math.max(0, Math.ceil(-Math.log10(step / factor) - 1e-9)));
	return number.length > 5 ? number + unit : `${number} ${unit}`;
}
