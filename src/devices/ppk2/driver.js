// Driver for the Nordic Power Profiler Kit II, independent of the transport.
import { Device } from '../device.js';
import {
	NATIVE_SAMPLE_RATE, StreamDecoder, VOLTAGE_MAX_MV, VOLTAGE_MIN_MV,
	command, parseMetadata,
} from './protocol.js';
import { firmwareQuerySupported, queryFirmware } from './firmware.js';

const METADATA_TIMEOUT_MS = 1500;
const METADATA_ATTEMPTS = 3;
const SETTLE_MS = 120;
const STALL_MS = 1500;
const STALL_RESTARTS = 3;

// Never fails, even when binary samples precede the text
const latin1 = new TextDecoder('latin1');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Ppk2 extends Device {
	#transport;
	#decoder = new StreamDecoder();
	#text = null; // collects the metadata answer while it is awaited
	#watchdog = null;
	#lastData = 0;
	#restarts = 0;
	#reportedLoss = 0;
	#open = false;

	constructor(transport, { name = 'PPK2', simulated = false } = {}) {
		super();
		this.#transport = transport;
		this.info = { name, simulated, firmware: null, details: {}, calibration: null, metadataText: '' };
		this.capabilities = {
			modes: [
				{ id: 'source', label: 'Source meter', sourcesPower: true },
				{ id: 'ampere', label: 'Ampere meter', sourcesPower: false },
			],
			voltage: { min: VOLTAGE_MIN_MV / 1000, max: VOLTAGE_MAX_MV / 1000, step: 0.01 },
			powerSwitch: true,
			logicChannels: 8,
			sampleRate: NATIVE_SAMPLE_RATE,
			spikeFilter: true,
			calibration: true,
			firmwareQuery: !simulated && firmwareQuerySupported(),
		};
	}

	async open() {
		const transport = this.#transport;
		transport.onData = (data) => this.#receive(data);
		transport.onClose = (reason) => this.#gone(reason);
		await transport.open();
		this.#open = true;
		try {
			// A previous session may have left the instrument streaming.
			await transport.write(command.stopSampling());
			await delay(SETTLE_MS);
			const text = await this.#readMetadata();
			const metadata = parseMetadata(text);
			this.info.metadataText = text;
			this.info.calibration = metadata.calibration;
			this.info.calibrationWarnings = metadata.warnings;
			this.info.details = { calibrated: metadata.calibrated, hardware: metadata.fields.hw ?? null, ia: metadata.fields.ia ?? null };
			this.#decoder.calibration = metadata.calibration;
			this.updateState({ mode: metadata.mode, voltage: metadata.voltage, power: false });
		} catch (error) {
			await this.#shutDown();
			throw error;
		}
	}

	async close() {
		if (!this.#open) return;
		clearInterval(this.#watchdog);
		try {
			if (this.state.sampling) await this.#transport.write(command.stopSampling());
			// Never leave a target powered without anybody watching.
			await this.#transport.write(command.setOutput(false));
			await delay(30);
		} catch {
			// The instrument may already be gone.
		}
		await this.#shutDown();
		this.updateState({ sampling: false, power: false });
		this.emit('closed', { reason: null });
	}

	async setMode(mode) {
		// The output must be off while the source is switched in.
		await this.#transport.write(command.setOutput(false));
		await this.#transport.write(command.setMode(mode));
		// As an ampere meter the "output" is the path from VIN to VOUT.
		const power = mode === 'ampere';
		if (power) await this.#transport.write(command.setOutput(true));
		this.updateState({ mode, power });
	}

	async setVoltage(volt) {
		await this.#transport.write(command.setVoltage(volt * 1000));
		this.#decoder.volt = volt;
		this.updateState({ voltage: volt });
	}

	async setPower(on) {
		await this.#transport.write(command.setOutput(on));
		this.updateState({ power: on });
	}

	setSpikeFilter(on) {
		this.#decoder.spikeFilter = on;
		this.updateState({ spikeFilter: on });
	}

	async start() {
		this.#decoder.reset();
		this.#decoder.volt = this.state.voltage ?? 3;
		this.#restarts = 0;
		this.#reportedLoss = 0;
		this.#lastData = performance.now();
		this.updateState({ sampling: true });
		await this.#transport.write(command.startSampling());
		this.#watchdog = setInterval(() => this.#checkStall(), 500);
	}

	async stop() {
		clearInterval(this.#watchdog);
		await this.#transport.write(command.stopSampling());
		await delay(40); // let the samples in flight arrive
		this.updateState({ sampling: false });
	}

	async queryFirmware(options) {
		if (!this.capabilities.firmwareQuery) return null;
		const firmware = await queryFirmware(options);
		if (firmware) {
			this.info.firmware = firmware;
			this.emit('state', this.state);
		}
		return firmware;
	}

	#receive(data) {
		if (this.#text !== null) {
			this.#text.push(data);
			return;
		}
		if (!this.state.sampling) return;
		this.#lastData = performance.now();
		const samples = this.#decoder.decode(data);
		if (samples.current.length) this.emit('samples', samples);
		if (this.#decoder.lost > this.#reportedLoss + NATIVE_SAMPLE_RATE / 200) {
			this.#reportedLoss = this.#decoder.lost;
			this.emit('notice', { level: 'warning', text: `${this.#decoder.lost} samples were lost on the way. Try another USB port or cable, without a hub.` });
		}
	}

	async #readMetadata() {
		for (let attempt = 0; attempt < METADATA_ATTEMPTS; attempt++) {
			this.#text = [];
			await this.#transport.write(command.getMetadata());
			const deadline = performance.now() + METADATA_TIMEOUT_MS;
			while (performance.now() < deadline) {
				await delay(20);
				const text = this.#text.map((part) => latin1.decode(part)).join('');
				const end = text.indexOf('END');
				if (end >= 0) {
					this.#text = null;
					// Remaining samples can precede the answer; start at its first key.
					const begin = text.search(/Calibrated\s*:|R0\s*:/);
					if (begin >= 0 && begin < end) return text.slice(begin, end).trim();
					break;
				}
			}
		}
		this.#text = null;
		throw new Error('This port does not answer like a PPK2. The instrument offers two serial ports - please connect again and pick the other one.');
	}

	// The stream is known to dry up on some systems after a long time.
	#checkStall() {
		if (!this.state.sampling) return;
		const silence = performance.now() - this.#lastData;
		if (silence < STALL_MS) return;
		if (this.#restarts >= STALL_RESTARTS) {
			clearInterval(this.#watchdog);
			this.updateState({ sampling: false });
			this.emit('notice', { level: 'error', text: 'The instrument stopped sending data. Unplug it, plug it in again and reconnect.' });
			return;
		}
		this.#restarts++;
		this.#lastData = performance.now();
		// Keep the time axis honest: fill the silence with lost samples.
		const missing = Math.round((silence / 1000) * NATIVE_SAMPLE_RATE);
		this.emit('samples', { current: new Float32Array(missing).fill(NaN), logic: new Uint8Array(missing) });
		this.#decoder.reset();
		this.emit('notice', { level: 'warning', text: 'No data for a moment, sampling was restarted.' });
		this.#transport.write(command.startSampling()).catch(() => {});
	}

	#gone(reason) {
		clearInterval(this.#watchdog);
		this.#open = false;
		this.updateState({ sampling: false, power: false });
		this.emit('closed', { reason });
	}

	async #shutDown() {
		this.#open = false;
		this.#transport.onData = () => {};
		this.#transport.onClose = () => {};
		await this.#transport.close();
	}
}

