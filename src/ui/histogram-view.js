// Draws a histogram on a canvas in the style of the main chart.
import { pickPrefix, si } from '../core/format.js';
import { HISTOGRAM_FLOOR, positionOf, shareBelow, valueAt } from '../measure/histogram.js';
import { niceStep } from './chart.js';
import { el } from './dom.js';

const LEFT = 44;
const RIGHT = 10;
const TOP = 20;
const BOTTOM = 22;
const FLOOR_WIDTH = 14; // bar for everything at or below the floor
const FLOOR_GAP = 4;

const NEAR = { mouse: 6, touch: 16 }; // how far a pointer may miss the cursor

// Two cursors: one follows the pointer, the other is set with a click and stays
// at its current, also when the data or the scale change.
export class HistogramView {
	#data = null;
	#pointer = null; // { x, y } on the canvas
	#fixed = null; // ampere
	#press = null; // { x, onFixed, moved }
	#onCursor;
	#scheduled = false;

	/** @param onCursor called after a cursor has moved, at most once per frame */
	constructor(onCursor) {
		this.#onCursor = onCursor;
		this.canvas = el('canvas', { class: 'histogram', role: 'img', 'aria-label': 'Histogram of the current' });
		const { canvas } = this;
		canvas.addEventListener('pointermove', (e) => this.#move(e));
		canvas.addEventListener('pointerdown', (e) => {
			if (!this.#data || (e.pointerType === 'mouse' && e.button !== 0)) return;
			this.#press = { x: e.offsetX, onFixed: this.#onFixed(e), moved: false };
			canvas.setPointerCapture(e.pointerId);
			this.#move(e);
		});
		canvas.addEventListener('pointerup', (e) => {
			const press = this.#press;
			this.#press = null;
			if (press && !press.moved) this.#fixed = press.onFixed ? null : this.#valueAt(e.offsetX);
			if (e.pointerType !== 'mouse') this.#pointer = null;
			this.#changed();
		});
		for (const type of ['pointerleave', 'pointercancel']) {
			canvas.addEventListener(type, () => { this.#press = null; this.#pointer = null; this.#changed(); });
		}
		new ResizeObserver(() => this.#draw()).observe(canvas);
	}

	/** data: { histogram, counts, logShare, color: name of a CSS variable } */
	show(data) {
		this.#data = data;
		this.#draw();
	}

	/** Ampere; null if not set. */
	get fixed() { return this.#fixed; }

	/** Bar below the pointer, -1 for the floor, null for none. */
	get bar() { return this.#pointer && !this.#press?.onFixed ? this.#barAt(this.#pointer.x) : null; }

	/** Current at the pointer in ampere; null outside of the axis. */
	get moving() { return this.bar === null || this.bar < 0 ? null : this.#valueAt(this.#pointer.x); }

	#area() {
		const start = LEFT + (this.#data.histogram.floor ? FLOOR_WIDTH + FLOOR_GAP : 0);
		return { start, width: Math.max(1, this.canvas.clientWidth - RIGHT - start), height: Math.max(1, this.canvas.clientHeight - TOP - BOTTOM) };
	}

	#barAt(x) {
		if (!this.#data) return null;
		const { start, width } = this.#area();
		if (x < LEFT || x > start + width) return null;
		if (x < start) return -1;
		return Math.min(this.#data.counts.length - 1, Math.floor(((x - start) / width) * this.#data.counts.length));
	}

	#valueAt(x) {
		const { start, width } = this.#area();
		return x < start ? null : valueAt(this.#data.histogram, Math.min(1, (x - start) / width));
	}

	/** Horizontal place of a current; null if it is not on the axis. */
	#toX(value) {
		const { start, width } = this.#area();
		const position = positionOf(this.#data.histogram, value);
		return position >= 0 && position <= 1 ? start + position * width : null;
	}

	#onFixed(e) {
		const x = this.#fixed === null ? null : this.#toX(this.#fixed);
		return x !== null && Math.abs(x - e.offsetX) <= (NEAR[e.pointerType] ?? NEAR.touch);
	}

	#move(e) {
		if (!this.#data) return;
		this.#pointer = { x: e.offsetX, y: e.offsetY };
		const press = this.#press;
		if (press && Math.abs(e.offsetX - press.x) > 3) press.moved = true;
		if (press?.onFixed && press.moved) {
			const { start, width } = this.#area();
			this.#fixed = this.#valueAt(Math.min(start + width, Math.max(start, e.offsetX)));
		}
		this.canvas.style.cursor = press?.onFixed || this.#onFixed(e) ? 'ew-resize' : 'crosshair';
		this.#changed();
	}

	#changed() {
		if (this.#scheduled) return;
		this.#scheduled = true;
		requestAnimationFrame(() => { this.#scheduled = false; this.#onCursor(); });
	}

	#draw() {
		const { canvas } = this;
		if (!this.#data || !canvas.clientWidth) return;
		const { histogram: h, counts, logShare, color } = this.#data;
		const ratio = window.devicePixelRatio || 1;
		const w = Math.round(canvas.clientWidth * ratio);
		const hh = Math.round(canvas.clientHeight * ratio);
		if (canvas.width !== w || canvas.height !== hh) { canvas.width = w; canvas.height = hh; }
		const css = getComputedStyle(canvas);
		const paint = (name) => css.getPropertyValue(`--${name}`);
		const ctx = canvas.getContext('2d');
		ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
		ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
		ctx.font = `11px ${paint('mono')}`;
		ctx.lineWidth = 1;
		const { start, width, height } = this.#area();
		const bottom = TOP + height;

		// Share of the time, upwards
		const shares = Array.from(counts, (c) => c / h.total);
		const floor = h.floor / h.total;
		const largest = Math.max(floor, ...shares);
		let toY;
		const ticks = [];
		if (logShare) {
			const smallest = Math.min(...[floor, ...shares].filter((s) => s > 0));
			const top = Math.ceil(Math.log10(largest) - 1e-9);
			// One decade of room, so that the smallest bar can be seen
			const low = Math.min(top - 1, Math.floor(Math.log10(smallest) - 0.3));
			toY = (s) => bottom - (height * (Math.log10(s) - low)) / (top - low);
			const every = Math.ceil((top - low) / (height / 22));
			for (let d = top; d >= low; d -= every) ticks.push(10 ** d);
		} else {
			toY = (s) => bottom - (height * s) / (largest * 1.05);
			const step = niceStep(largest * 1.05, 4);
			for (let k = 0; k * step <= largest * 1.05; k++) ticks.push(k * step);
		}
		ctx.textAlign = 'right';
		ctx.textBaseline = 'middle';
		for (const t of ticks) {
			const y = Math.round(toY(t)) + 0.5;
			stroke(ctx, paint('grid'), LEFT, y, start + width, y);
			ctx.fillStyle = paint('text');
			ctx.fillText(String(Number((t * 100).toPrecision(3))), LEFT - 5, y);
		}
		ctx.textAlign = 'left';
		ctx.fillText('% of time', 6, 9);

		// Current, to the right
		ctx.textBaseline = 'top';
		ctx.textAlign = 'center';
		let free = -Infinity;
		const taken = [];
		if (h.floor) {
			ctx.fillText('≤', LEFT + FLOOR_WIDTH / 2, bottom + 6);
			free = LEFT + FLOOR_WIDTH;
		}
		for (const t of currentTicks(h, width)) {
			const x = start + positionOf(h, t.value) * width;
			stroke(ctx, paint('grid'), Math.round(x) + 0.5, TOP, Math.round(x) + 0.5, bottom);
			const half = ctx.measureText(t.label).width / 2;
			const centre = Math.min(canvas.clientWidth - half - 2, Math.max(x, free + half + 2));
			if (Math.abs(centre - x) > half || taken.some((o) => Math.abs(o.centre - centre) < o.half + half + 8)) continue;
			taken.push({ centre, half });
			ctx.fillStyle = paint('text');
			ctx.fillText(t.label, centre, bottom + 6);
		}

		const active = this.bar;
		const bar = (share, x, barWidth, bright) => {
			if (!share) return;
			ctx.fillStyle = paint(bright ? 'bright' : color);
			const y = Math.min(bottom - 1, toY(share)); // a rare value stays visible
			ctx.fillRect(x, y, barWidth, bottom - y);
		};
		const pitch = width / counts.length;
		const gap = pitch >= 4 ? 1 : 0;
		shares.forEach((s, i) => bar(s, start + i * pitch, Math.max(1, pitch - gap), i === active));
		if (h.floor) bar(floor, LEFT + 1, FLOOR_WIDTH - 1, active === -1);
		stroke(ctx, paint('axis'), LEFT, bottom + 0.5, start + width, bottom + 0.5);
		this.#drawCursors(ctx, paint);
	}

	#drawCursors(ctx, paint) {
		const h = this.#data.histogram;
		const { start, width, height } = this.#area();
		const bottom = TOP + height;
		ctx.textBaseline = 'middle';
		const x = this.#fixed === null ? null : this.#toX(this.#fixed);
		if (x !== null) {
			ctx.lineWidth = 2;
			stroke(ctx, paint('trigger'), Math.round(x), TOP - 3, Math.round(x), bottom);
			ctx.lineWidth = 1;
			const label = si(this.#fixed, 'A');
			const half = ctx.measureText(label).width / 2;
			ctx.textAlign = 'center';
			ctx.fillStyle = paint('trigger');
			ctx.fillText(label, Math.min(start + width - half, Math.max(LEFT + 44 + half, x)), 9);
		}
		const { moving } = this;
		if (moving === null) return;
		const { x: px, y: py } = this.#pointer;
		stroke(ctx, paint('text'), Math.round(px) + 0.5, TOP, Math.round(px) + 0.5, bottom);
		const lines = [si(moving, 'A'), `${percent(shareBelow(h, moving))} % below`];
		if (this.#fixed !== null && width > 400) { // also in the text below the histogram
			lines.push(`Δ ${si(Math.abs(moving - this.#fixed), 'A')}`, `${percent(Math.abs(shareBelow(h, moving) - shareBelow(h, this.#fixed)))} % between`);
		}
		const boxWidth = Math.max(...lines.map((t) => ctx.measureText(t).width)) + 14;
		const boxHeight = lines.length * 14 + 8;
		const left = px + 12 + boxWidth > start + width ? Math.max(LEFT, px - 12 - boxWidth) : px + 12;
		const top = Math.min(Math.max(TOP + 2, py - boxHeight / 2), bottom - boxHeight - 2);
		ctx.fillStyle = paint('screen');
		ctx.strokeStyle = paint('axis');
		ctx.beginPath();
		ctx.rect(left, top, boxWidth, boxHeight);
		ctx.fill();
		ctx.stroke();
		ctx.fillStyle = paint('text');
		ctx.textAlign = 'left';
		lines.forEach((t, i) => ctx.fillText(t, left + 7, top + 11 + i * 14));
	}
}

/** Share as a number in percent. */
export const percent = (share) => String(Number((share * 100).toPrecision(3)));

function stroke(ctx, color, x0, y0, x1, y1) {
	ctx.strokeStyle = color;
	ctx.beginPath();
	ctx.moveTo(x0, y0);
	ctx.lineTo(x1, y1);
	ctx.stroke();
}

function currentTicks(h, width) {
	const ticks = [];
	if (h.scale === 'log' && h.hi / h.lo >= 10) {
		// Decades first, they win where the space is short
		for (const factor of [1, 3]) {
			for (let d = Math.floor(Math.log10(h.lo)); d <= Math.log10(h.hi); d++) {
				const value = Number(`${factor}e${d}`);
				if (value >= h.lo * 0.9999 && value <= h.hi) ticks.push({ value, label: si(value, 'A', 1) });
			}
		}
		return ticks;
	}
	const step = niceStep(h.hi - h.lo, Math.max(2, Math.floor(width / 80)));
	const prefix = pickPrefix(Math.max(Math.abs(h.lo), Math.abs(h.hi)));
	const digits = Math.max(0, Math.ceil(-Math.log10(step / prefix.factor) - 1e-9));
	for (let k = Math.ceil(h.lo / step); k * step <= h.hi; k++) {
		ticks.push({ value: k * step, label: `${((k * step) / prefix.factor).toFixed(digits)} ${prefix.symbol}A` });
	}
	return ticks;
}

/** Limits of a bar as text; needs more digits where the bars are narrow. */
export function barRange(h, bar, n) {
	if (bar < 0) return `≤ ${si(HISTOGRAM_FLOOR, 'A', 3)}`;
	const from = valueAt(h, bar / n);
	const to = valueAt(h, (bar + 1) / n);
	const prefix = pickPrefix(Math.max(Math.abs(from), Math.abs(to)));
	const digits = Math.min(6, Math.max(0, 1 - Math.floor(Math.log10((to - from) / prefix.factor))));
	const number = (v) => (v / prefix.factor).toFixed(digits);
	return `${number(from)} to ${number(to)} ${prefix.symbol}A`;
}
