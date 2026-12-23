// Minimal typed-by-convention event emitter shared by devices, recordings and
// the application state.
export class Emitter {
	#listeners = new Map();

	/** Subscribe; returns a function that unsubscribes. */
	on(type, listener) {
		if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
		this.#listeners.get(type).add(listener);
		return () => this.#listeners.get(type)?.delete(listener);
	}

	emit(type, detail) {
		for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(detail);
	}
}
