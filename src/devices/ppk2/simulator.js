// Simulated PPK2. It speaks the real wire protocol, so demo mode and the tests
// run through exactly the same driver and decoder as the hardware does.
import {
	COUNTER_MODULO, NATIVE_SAMPLE_RATE, RANGES, SAMPLE_BYTES, VOLT_PER_COUNT, packSample,
} from './protocol.js';

// Upper limit of each measurement range in ampere; the last one is open.
const RANGE_LIMITS = [50e-6, 500e-6, 5e-3, 60e-3, Infinity];
const TICK_MS = 30;
const MAX_BACKLOG_S = 2;

// An invented but typical calibration set.
export const SIMULATED_METADATA = `Calibrated: 1
R0: 1003.3506
R1: 101.5865
R2: 10.3027
R3: 0.9636
R4: 0.0564
GS0: 0.0000
GS1: 112.7890
GS2: 18.0115
GS3: 2.4217
GS4: 0.0729
GI0: 1.0000
GI1: 0.9695
GI2: 0.9609
GI3: 0.9519
GI4: 0.9582
O0: 112.9420
O1: 75.4627
O2: 64.6020
O3: 50.4983
O4: 87.2177
S0: 0.000000048
S1: 0.000000596
S2: 0.000005281
S3: 0.000062577
S4: 0.002940743
I0: -0.000000104
I1: -0.000001443
I2: 0.000036439
I3: -0.000374119
I4: -0.009388455
UG0: 1.00
UG1: 1.00
UG2: 1.00
UG3: 1.00
UG4: 1.00
HW: 0
IA: 56
mode: 2
VDD: 3000
END
`;

/** Inverse of countsToAmpere: the ADC reading that represents a current. */
export function ampereToAdc(calibration, range, ampere, volt) {
	const { r, gs, gi, o, s, i, ug } = calibration;
	const y = ampere / ug[range] - s[range] * volt - i[range];
	const a = gs[range];
	const b = gi[range];
	const x = Math.abs(a) < 1e-12 ? y / b : (-b + Math.sqrt(Math.max(0, b * b + 4 * a * y))) / (2 * a);
	const counts = (x * r[range]) / VOLT_PER_COUNT + o[range];
	return Math.max(0, Math.min(0x3fff, Math.round(counts / 4)));
}

export class Ppk2Simulator {
	onData = () => {};
	onClose = () => {};
	#signal;
	#calibration;
	#timer = null;
	#counter = 0;
	#sent = 0;
	#started = 0;
	#range = 0;
	#time = 0; // seconds since the simulated target was switched on
	#output = false;
	#mode = 2;
	#volt = 3;

	/**
	 * @param {(seconds: number, volt: number) => { ampere: number, logic: number }} signal
	 * @param {object} calibration as parsed from `metadata`
	 */
	constructor(signal, calibration, { metadata = SIMULATED_METADATA } = {}) {
		this.#signal = signal;
		this.#calibration = calibration;
		this.metadata = metadata;
	}

	async open() {}

	async close() {
		clearInterval(this.#timer);
	}

	async write(data) {
		const [opcode, a = 0, b = 0] = data;
		switch (opcode) {
			case 0x06:
				clearInterval(this.#timer);
				this.#started = performance.now();
				this.#sent = 0;
				this.#timer = setInterval(() => this.#tick(), TICK_MS);
				break;
			case 0x07:
				clearInterval(this.#timer);
				break;
			case 0x0c:
				if (a && !this.#output) this.#time = 0;
				this.#output = a !== 0;
				break;
			case 0x0d:
				this.#volt = ((a << 8) | b) / 1000;
				break;
			case 0x11:
				this.#mode = a;
				break;
			case 0x19:
				setTimeout(() => this.onData(new TextEncoder().encode(this.metadata)), 5);
				break;
		}
	}

	#tick() {
		const due = Math.floor(((performance.now() - this.#started) / 1000) * NATIVE_SAMPLE_RATE);
		let n = due - this.#sent;
		if (n > MAX_BACKLOG_S * NATIVE_SAMPLE_RATE) {
			// The page was suspended; continue from now on.
			this.#started += ((n - NATIVE_SAMPLE_RATE / 10) / NATIVE_SAMPLE_RATE) * 1000;
			n = NATIVE_SAMPLE_RATE / 10;
		}
		if (n <= 0) return;
		this.#sent += n;
		this.onData(this.produce(n));
	}

	/** Encode the next n samples. */
	produce(n) {
		const bytes = new Uint8Array(n * SAMPLE_BYTES);
		const view = new DataView(bytes.buffer);
		// As an ampere meter an external 3 V supply is assumed.
		const volt = this.#mode === 2 ? this.#volt : 3;
		for (let k = 0; k < n; k++) {
			const { ampere, logic } = this.#output ? this.#signal(this.#time, volt) : { ampere: 0, logic: 0 };
			this.#time += 1 / NATIVE_SAMPLE_RATE;
			// Ranges switch up at once and down with some hysteresis.
			while (this.#range < RANGES - 1 && ampere > RANGE_LIMITS[this.#range]) this.#range++;
			while (this.#range > 0 && ampere < RANGE_LIMITS[this.#range - 1] * 0.8) this.#range--;
			const adc = ampereToAdc(this.#calibration, this.#range, ampere, this.#volt);
			view.setUint32(k * SAMPLE_BYTES, packSample(adc, this.#range, this.#counter, logic), true);
			this.#counter = (this.#counter + 1) % COUNTER_MODULO;
		}
		return bytes;
	}
}
