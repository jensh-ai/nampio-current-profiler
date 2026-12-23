// Persistent user settings. Storage can be unavailable (private mode, blocked
// cookies), so every access is guarded and the app then runs with defaults.
import { Emitter } from './emitter.js';

const STORAGE_KEY = 'nampio.settings.v2';
const OLD_STORAGE_KEY = 'nampio.settings.v1';

export const DEFAULTS = Object.freeze({
	// device
	mode: 'source', // 'source' | 'ampere'
	voltage: 3.0, // volt
	voltageLimit: 3.3, // volt, upper end of the voltage control
	sampleRate: 100000,
	spikeFilter: true,
	autoConnect: true,
	outputLeftOn: false, // the output was on when the instrument was last used
	// view
	span: 10, // seconds visible while following live data
	yScale: 'linear', // 'linear' | 'log'
	tool: 'pan', // what dragging does: 'pan' | 'select'
	theme: 'light', // 'light' | 'dark'
	digitalChannels: 0, // bit mask of visible channels
	chargeInAh: false,
	panels: [], // ids of open measurement panels
	confirmReplace: true,
	// trigger, see src/measure/trigger.js
	triggerOn: false,
	triggerSource: 'current', // 'current' | 'D0' ... 'D7'
	triggerEdge: 'rising', // 'rising' | 'falling' | 'both'
	triggerLevel: 1e-3, // ampere
	triggerQuiet: 0.01, // seconds
	triggerPosition: 0.2, // where a trigger point is shown, fraction of the window
	triggerMode: 'mark', // 'mark' | 'follow' | 'single'
});

export class Settings extends Emitter {
	#values;
	#storage;
	#changed; // only these are stored, so that better defaults reach everybody

	constructor(storage = safeLocalStorage()) {
		super();
		this.#storage = storage;
		this.#changed = this.#read();
		/** Nothing was stored yet: the app runs for the first time in this browser. */
		this.firstUse = Object.keys(this.#changed).length === 0;
		this.#values = { ...DEFAULTS, ...this.#changed };
	}

	get(key) {
		return this.#values[key];
	}

	set(key, value) {
		if (!(key in DEFAULTS)) throw new Error(`Unknown setting: ${key}`);
		if (this.#values[key] === value) return;
		this.#values[key] = value;
		this.#changed[key] = value;
		try {
			this.#storage?.setItem(STORAGE_KEY, JSON.stringify(this.#changed));
		} catch {
			// Not persisted; the value still applies to this session.
		}
		this.emit('change', { key, value });
		this.emit(key, value);
	}

	#read() {
		try {
			const stored = JSON.parse(this.#storage?.getItem(STORAGE_KEY) ?? 'null') ?? this.#readOld();
			// Only accept known keys of the expected type, so that a damaged or
			// outdated entry can never put the app into an odd state.
			return Object.fromEntries(
				Object.entries(stored).filter(
					([key, value]) =>
						key in DEFAULTS &&
						typeof value === typeof DEFAULTS[key] &&
						Array.isArray(value) === Array.isArray(DEFAULTS[key]) &&
						(typeof value !== 'number' || Number.isFinite(value)),
				),
			);
		} catch {
			return {};
		}
	}

	// Version 1 stored the defaults too, among them a higher voltage limit.
	#readOld() {
		const { voltageLimit: _, ...old } = JSON.parse(this.#storage?.getItem(OLD_STORAGE_KEY) ?? '{}');
		return old;
	}
}

function safeLocalStorage() {
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}
