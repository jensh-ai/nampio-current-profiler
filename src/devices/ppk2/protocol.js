// PPK2 wire protocol: command encoding, metadata parsing and conversion of the
// sample stream. Pure functions and classes without any I/O.
// Documented in docs/protocols/ppk2-serial.md.

export const USB_VENDOR_ID = 0x1915;
export const USB_PRODUCT_ID = 0xc00a;

export const RANGES = 5;
export const NATIVE_SAMPLE_RATE = 100000;
export const SAMPLE_BYTES = 4;
export const COUNTER_MODULO = 64;
export const VOLTAGE_MIN_MV = 800;
export const VOLTAGE_MAX_MV = 5000;

/** Ampere-meter reading per raw count, before dividing by the shunt value. */
export const VOLT_PER_COUNT = 1.8 / 163840;

const OPCODE = Object.freeze({
	SAMPLING_START: 0x06,
	SAMPLING_STOP: 0x07,
	OUTPUT_SWITCH: 0x0c,
	REGULATOR_SET: 0x0d,
	MODE_SET: 0x11,
	METADATA_GET: 0x19,
});

export const MODE_CODE = Object.freeze({ ampere: 1, source: 2 });

/** The commands this app uses. Unverified opcodes are documented, not sent. */
export const command = Object.freeze({
	startSampling: () => Uint8Array.of(OPCODE.SAMPLING_START),
	stopSampling: () => Uint8Array.of(OPCODE.SAMPLING_STOP),
	setOutput: (on) => Uint8Array.of(OPCODE.OUTPUT_SWITCH, on ? 1 : 0),
	setMode: (mode) => {
		if (!(mode in MODE_CODE)) throw new RangeError(`Unknown mode: ${mode}`);
		return Uint8Array.of(OPCODE.MODE_SET, MODE_CODE[mode]);
	},
	setVoltage: (millivolt) => {
		const mv = Math.round(millivolt);
		// Refuse instead of clamping: a wrong supply voltage destroys hardware.
		if (!(mv >= VOLTAGE_MIN_MV && mv <= VOLTAGE_MAX_MV)) throw new RangeError(`Voltage out of range: ${millivolt} mV`);
		return Uint8Array.of(OPCODE.REGULATOR_SET, mv >> 8, mv & 0xff);
	},
	getMetadata: () => Uint8Array.of(OPCODE.METADATA_GET),
});

export const NOMINAL_SHUNTS = Object.freeze([1031.64, 101.65, 10.15, 0.94, 0.043]);

/** Values used where the instrument does not report a usable one. */
export function defaultCalibration() {
	const all = (value) => new Array(RANGES).fill(value);
	return { r: [...NOMINAL_SHUNTS], gs: all(1), gi: all(1), o: all(0), s: all(0), i: all(0), ug: all(1) };
}

/**
 * Parse the text block returned for METADATA_GET.
 * @returns {{ fields: Object<string, number|string|null>, calibration, warnings: string[],
 *   voltage: number|null, mode: string|null, calibrated: boolean|null }}
 */
export function parseMetadata(text) {
	const fields = {};
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s*([A-Za-z]+\d?)\s*:\s*(.*?)\s*$/.exec(line);
		if (!match) continue;
		const [, key, raw] = match;
		// The firmware prints "-nan" for values that were never written.
		fields[key.toLowerCase()] = /nan/i.test(raw) || raw === '' ? null : Number.isFinite(Number(raw)) ? Number(raw) : raw;
	}

	const calibration = defaultCalibration();
	const warnings = [];
	for (const key of Object.keys(calibration)) {
		for (let range = 0; range < RANGES; range++) {
			const value = fields[key + range];
			const name = `${key.toUpperCase()}${range}`;
			if (typeof value !== 'number') {
				warnings.push(`${name} is missing, using the default ${calibration[key][range]}`);
				continue;
			}
			if (key === 'r') {
				if (!(value > 0)) {
					warnings.push(`${name} is ${value}, using the nominal ${NOMINAL_SHUNTS[range]} Ω`);
					continue;
				}
				if (Math.abs(value / NOMINAL_SHUNTS[range] - 1) > 0.5) {
					warnings.push(`${name} = ${value} Ω is far from the nominal ${NOMINAL_SHUNTS[range]} Ω`);
				}
			}
			// A zero gain would turn every reading of the range into an offset.
			if ((key === 'gi' || key === 'ug') && value === 0) {
				warnings.push(`${name} is 0, using 1`);
				continue;
			}
			calibration[key][range] = value;
		}
	}
	const mv = fields.vdd;
	return {
		fields,
		calibration,
		warnings,
		voltage: typeof mv === 'number' && mv >= VOLTAGE_MIN_MV && mv <= VOLTAGE_MAX_MV ? mv / 1000 : null,
		mode: Object.keys(MODE_CODE).find((name) => MODE_CODE[name] === fields.mode) ?? null,
		calibrated: typeof fields.calibrated === 'number' ? fields.calibrated !== 0 : null,
	};
}

/** Convert one ADC reading to ampere. `counts` is the 14-bit field times four. */
export function countsToAmpere(calibration, range, counts, volt) {
	const x = ((counts - calibration.o[range]) * VOLT_PER_COUNT) / calibration.r[range];
	return (
		calibration.ug[range] *
		(x * (calibration.gs[range] * x + calibration.gi[range]) + calibration.s[range] * volt + calibration.i[range])
	);
}

/** Pack a sample the way the instrument does; used by the simulator and tests. */
export function packSample(adc14, range, counter, logic) {
	return ((adc14 & 0x3fff) | ((range & 7) << 14) | ((counter & 63) << 18) | ((logic & 0xff) << 24)) >>> 0;
}

const GLITCH_LIMIT = 4; // samples to wait before a counter jump counts as loss
const MISALIGNED_LIMIT = 24; // inconsistent samples in a row before resynchronising

/**
 * Turns the byte stream into calibrated samples.
 *
 * A 6-bit counter in every sample reveals lost data. Missing samples are
 * replaced by NaN, single corrupted counters are ignored, and if the stream
 * has slipped by one to three bytes the decoder finds the sample boundary again.
 */
export class StreamDecoder {
	constructor(calibration = defaultCalibration(), volt = 3) {
		this.calibration = calibration;
		this.volt = volt;
		this.spikeFilter = true;
		this.reset();
	}

	reset() {
		this.rest = new Uint8Array(0);
		this.expected = -1;
		this.pending = []; // raw words whose counter does not fit
		this.alternative = -1;
		this.gap = 0;
		this.lost = 0;
		this.resyncs = 0;
		this.previousRange = -1;
		this.smooth = NaN;
		this.smoothTop = NaN;
		this.settling = 0;
		this.sinceSwitch = 0;
	}

	/** @returns {{ current: Float32Array, logic: Uint8Array }} */
	decode(data) {
		let bytes = data;
		if (this.rest.length) {
			bytes = new Uint8Array(this.rest.length + data.length);
			bytes.set(this.rest);
			bytes.set(data, this.rest.length);
		}
		this.current = [];
		this.logic = [];
		let i = 0;
		while (i + SAMPLE_BYTES <= bytes.length) {
			const word = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
			i += SAMPLE_BYTES;
			this.#accept(word);
			if (this.pending.length >= MISALIGNED_LIMIT) {
				const shift = findAlignment(bytes, i);
				if (shift === null) break; // not enough data to decide yet
				i += shift;
				this.resyncs++;
				this.#lose(this.pending.length);
				this.pending = [];
				this.expected = -1;
			}
		}
		this.rest = bytes.slice(i);
		const result = { current: Float32Array.from(this.current), logic: Uint8Array.from(this.logic) };
		this.current = this.logic = null;
		return result;
	}

	#accept(word) {
		const counter = (word >>> 18) & 63;
		if (this.expected < 0) this.expected = counter;
		if (counter === this.expected) {
			// Whatever is pending only had a damaged counter.
			for (const w of this.pending) this.#convert(w);
			this.pending = [];
			this.#convert(word);
		} else {
			if (this.pending.length === 0 || counter !== this.alternative) {
				this.gap = (counter - this.expected) & 63;
				this.run = 0;
			}
			this.run++;
			this.alternative = (counter + 1) & 63;
			this.pending.push(word);
			if (this.run >= GLITCH_LIMIT) {
				// The counter continues consistently from another value: real loss.
				this.#lose(this.gap);
				for (const w of this.pending) this.#convert(w);
				this.pending = [];
				this.expected = counter;
			}
		}
		this.expected = (this.expected + 1) & 63;
	}

	#lose(n) {
		this.lost += n;
		for (let k = 0; k < n; k++) {
			this.current.push(NaN);
			this.logic.push(0);
		}
	}

	#convert(word) {
		const range = Math.min((word >>> 14) & 7, RANGES - 1);
		const value = countsToAmpere(this.calibration, range, (word & 0x3fff) * 4, this.volt);
		this.current.push(this.spikeFilter ? this.#filter(range, value) : value);
		this.logic.push(word >>> 24);
	}

	// Switching the shunt disturbs the next readings. As in Nordic's app they
	// are replaced by an exponential average; the top range settles slower.
	#filter(range, value) {
		const top = range === RANGES - 1;
		const before = this.smooth;
		const beforeTop = this.smoothTop;
		this.smooth = before === before ? before + 0.18 * (value - before) : value;
		this.smoothTop = beforeTop === beforeTop ? beforeTop + 0.06 * (value - beforeTop) : value;
		const switched = this.previousRange >= 0 && this.previousRange !== range;
		this.previousRange = range;
		if (switched) {
			this.settling = 3;
			this.sinceSwitch = 0;
		} else if (this.settling > 0) {
			this.sinceSwitch++;
		} else {
			return value;
		}
		this.settling--;
		if (!top) return this.smooth;
		if (this.sinceSwitch < 2) {
			this.smooth = before;
			this.smoothTop = beforeTop;
		}
		return this.smoothTop;
	}
}

/** Offset 0..3 at which the counter runs consistently, or null if undecidable. */
function findAlignment(bytes, start) {
	const NEEDED = 12;
	if (bytes.length - start < (NEEDED + 1) * SAMPLE_BYTES) return null;
	let best = { shift: 0, score: -1 };
	for (let shift = 0; shift < SAMPLE_BYTES; shift++) {
		let score = 0;
		let previous = -1;
		for (let k = 0; k < NEEDED; k++) {
			const counter = (bytes[start + shift + k * SAMPLE_BYTES + 2] >> 2) & 63;
			if (previous >= 0 && counter === ((previous + 1) & 63)) score++;
			previous = counter;
		}
		if (score > best.score) best = { shift, score };
	}
	return best.shift;
}
