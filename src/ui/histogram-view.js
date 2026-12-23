// Draws a histogram on a canvas in the style of the main chart.
import { pickPrefix, si } from '../core/format.js';
import { HISTOGRAM_FLOOR, positionOf, valueAt } from '../measure/histogram.js';
import { niceStep } from './chart.js';
import { el } from './dom.js';

const LEFT = 44;
const RIGHT = 10;
const TOP = 20;
const BOTTOM = 22;
const FLOOR_WIDTH = 14; // bar for everything at or below the floor
const FLOOR_GAP = 4;

export class HistogramView {
	#data = null;
	#pointer = null;
	#bar = null;
	#onHover;

	/** @param onHover called with the index of a bar, -1 for the floor, or null */
	constructor(onHover) {
		this.#onHover = onHover;
		this.canvas = el('canvas', { class: 'histogram', role: 'img', 'aria-label': 'Histogram of the current' });
		const point = (e) => { this.#pointer = e.offsetX; this.#hover(); };
		this.canvas.addEventListener('pointermove', point);
		this.canvas.addEventListener('pointerdown', point);
		// After a tap the bar stays selected; the mouse leaves for good.
		this.canvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { this.#pointer = null; this.#hover(); } });
		new ResizeObserver(() => this.#draw()).observe(this.canvas);
	}

	/** data: { histogram, counts, logShare, color: name of a CSS variable } */
	show(data) {
		this.#data = data;
		this.#bar = this.#barAt(this.#pointer);
		this.#draw();
		return this.#bar;
	}

	#area() {
		const start = LEFT + (this.#data.histogram.floor ? FLOOR_WIDTH + FLOOR_GAP : 0);
		return { start, width: Math.max(1, this.canvas.clientWidth - RIGHT - start), height: Math.max(1, this.canvas.clientHeight - TOP - BOTTOM) };
	}

	#barAt(x) {
		if (x === null || !this.#data) return null;
		const { start, width } = this.#area();
		if (x < LEFT || x > start + width) return null;
		if (x < start) return -1;
		return Math.min(this.#data.counts.length - 1, Math.floor(((x - start) / width) * this.#data.counts.length));
	}

	#hover() {
		const bar = this.#barAt(this.#pointer);
		if (bar === this.#bar) return;
		this.#bar = bar;
		this.#onHover(bar);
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

		const bar = (share, x, barWidth, active) => {
			if (!share) return;
			ctx.fillStyle = paint(active ? 'bright' : color);
			const y = Math.min(bottom - 1, toY(share)); // a rare value stays visible
			ctx.fillRect(x, y, barWidth, bottom - y);
		};
		const pitch = width / counts.length;
		const gap = pitch >= 4 ? 1 : 0;
		shares.forEach((s, i) => bar(s, start + i * pitch, Math.max(1, pitch - gap), i === this.#bar));
		if (h.floor) bar(floor, LEFT + 1, FLOOR_WIDTH - 1, this.#bar === -1);
		stroke(ctx, paint('axis'), LEFT, bottom + 0.5, start + width, bottom + 0.5);
	}
}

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
