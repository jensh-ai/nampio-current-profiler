// Byte transport over the Web Serial API.
//
// Transport interface, also implemented by the PPK2 simulator:
//   open(), close(), write(Uint8Array)
//   onData(Uint8Array), onClose(reason) are assigned by the driver
const BUFFER_SIZE = 1 << 20; // about 2.5 s of PPK2 data, survives a busy page

export function webSerialSupported() {
	return typeof navigator !== 'undefined' && !!navigator.serial;
}

export class WebSerialTransport {
	onData = () => {};
	onClose = () => {};
	#port;
	#reader = null;
	#loop = null;
	#closing = false;

	constructor(port) {
		this.#port = port;
	}

	/** Opens the browser's port chooser. Must be called from a user gesture. */
	static async request(filters) {
		return new WebSerialTransport(await navigator.serial.requestPort({ filters }));
	}

	/** Ports the user permitted earlier and that are plugged in now. */
	static async permitted(filters) {
		if (!webSerialSupported()) return [];
		const ports = await navigator.serial.getPorts();
		return ports
			.filter((port) => {
				const info = port.getInfo();
				return filters.some((f) => f.usbVendorId === info.usbVendorId && f.usbProductId === info.usbProductId);
			})
			.map((port) => new WebSerialTransport(port));
	}

	async open() {
		this.#closing = false;
		try {
			await this.#port.open({ baudRate: 115200, bufferSize: BUFFER_SIZE });
		} catch (error) {
			if (error.name === 'InvalidStateError' || error.name === 'NetworkError') {
				throw new Error('The port could not be opened. Is it in use by another program or tab, or is access denied?', { cause: error });
			}
			throw error;
		}
		// CDC ACM devices may stay silent until the host signals that it listens.
		await this.#port.setSignals?.({ dataTerminalReady: true }).catch(() => {});
		this.#loop = this.#read();
	}

	async write(data) {
		const writer = this.#port.writable.getWriter();
		try {
			await writer.write(data);
		} finally {
			writer.releaseLock();
		}
	}

	async close() {
		this.#closing = true;
		await this.#reader?.cancel().catch(() => {});
		await this.#loop;
		await this.#port.close().catch(() => {});
	}

	async #read() {
		let reason = 'The connection was lost.';
		// `readable` is replaced after a recoverable error such as an overrun and
		// becomes null once the device is gone.
		while (this.#port.readable && !this.#closing) {
			this.#reader = this.#port.readable.getReader();
			try {
				for (;;) {
					const { value, done } = await this.#reader.read();
					if (done) break;
					if (value.length) this.onData(value);
				}
				if (!this.#closing) break;
			} catch (error) {
				if (error.name === 'NetworkError') reason = 'The instrument was unplugged.';
			} finally {
				this.#reader.releaseLock();
				this.#reader = null;
			}
		}
		if (!this.#closing) {
			await this.#port.close().catch(() => {});
			this.onClose(reason);
		}
	}
}
