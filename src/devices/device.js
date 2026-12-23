// The contract every measurement device implements. The user interface only
// ever talks to this class, so a new instrument needs a driver and an entry in
// registry.js, nothing else. See docs/adding-a-device.md.
import { Emitter } from '../core/emitter.js';

/**
 * Events:
 *   'samples'  { current: Float32Array (ampere, NaN = lost), logic: Uint8Array }
 *   'state'    the device state changed, read `state`
 *   'notice'   { level: 'info' | 'warning' | 'error', text }
 *   'closed'   { reason } the connection is gone
 */
export class Device extends Emitter {
	/** What the instrument can do; the user interface adapts to this. */
	capabilities = {
		modes: [], // [{ id, label, sourcesPower }]
		voltage: null, // { min, max, step } in volt, null if not settable
		powerSwitch: false, // can switch the device under test on and off
		logicChannels: 0,
		sampleRate: 1, // native samples per second
		spikeFilter: false,
		calibration: false,
		firmwareQuery: false,
	};

	state = {
		mode: null,
		voltage: null, // volt
		power: false, // null: unknown, the instrument cannot tell
		sampling: false,
		spikeFilter: true,
	};

	/** { name, simulated, firmware: { version, status, detail } | null, details: {} } */
	info = { name: 'Device', simulated: false, firmware: null, details: {} };

	async open() { throw new Error('Not implemented'); }
	/** Stops sampling but leaves the output as it is; never throws. */
	async close() {}
	async start() { throw new Error('Not implemented'); }
	async stop() { throw new Error('Not implemented'); }
	async setMode(_mode) {}
	async setVoltage(_volt) {}
	async setPower(_on) {}
	setSpikeFilter(_on) {}
	/** Ask the instrument for its firmware version; may need a user gesture. */
	async queryFirmware(_options) { return null; }

	updateState(changes) {
		Object.assign(this.state, changes);
		this.emit('state', this.state);
	}
}
