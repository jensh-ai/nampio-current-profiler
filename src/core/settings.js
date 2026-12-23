// Persistent user settings. Storage can be unavailable (private mode, blocked
// cookies), so every access is guarded and the app then runs with defaults.
import { Emitter } from './emitter.js';

const STORAGE_KEY = 'nampio.settings.v1';

export const DEFAULTS = Object.freeze({
	// device
	mode: 'source', // 'source' | 'ampere'
	voltage: 3.0, // volt
	voltageLimit: 3.6, // volt, upper end of the voltage control
	sampleRate: 100000,
	spikeFilter: true,
	autoConnect: true,
	// view
	span: 10, // seconds visible while following live data
	yScale: 'linear', // 'linear' | 'log'
	theme: 'light', // 'light' | 'dark'
	digitalChannels: 0, // bit mask of visible channels
	chargeInAh: false,
	panels: [], // ids of open measurement panels
	confirmReplace: true,
});

export class Settings extends Emitter {
	#values;
	#storage;

	constructor(storage = safeLocalStorage()) {
		super();
		this.#storage = storage;
		this.#values = { ...DEFAULTS, ...this.#read() };
	}

	get(key) {
		return this.#values[key];
	}

	set(key, value) {
		if (!(key in DEFAULTS)) throw new Error(`Unknown setting: ${key}`);
		if (this.#values[key] === value) return;
		this.#values[key] = value;
		try {
			this.#storage?.setItem(STORAGE_KEY, JSON.stringify(this.#values));
		} catch {
			// Not persisted; the value still applies to this session.
		}
		this.emit('change', { key, value });
		this.emit(key, value);
	}

	#read() {
		try {
			const stored = JSON.parse(this.#storage?.getItem(STORAGE_KEY) ?? '{}');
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
}

function safeLocalStorage() {
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}
