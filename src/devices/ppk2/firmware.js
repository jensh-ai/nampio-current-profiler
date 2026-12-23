// Reads the firmware version of a PPK2. The serial metadata does not contain
// it; the instrument reports it through its vendor-specific USB interface
// ("nRF DFU trigger"), documented by Nordic in the nRF5 SDK.
//
// Only the read request 0x08 is ever sent. Request 0x00 on the same interface
// would reboot the instrument into its bootloader - never add it here.
import { USB_PRODUCT_ID, USB_VENDOR_ID } from './protocol.js';

const REQUEST_VERSION_STRING = 0x08;
const TRIGGER_CLASS = 0xff;
const TRIGGER_SUBCLASS = 0x01;
const TRIGGER_PROTOCOL = 0x01;
const TIMEOUT_MS = 2000;

/** Newest firmware known when this file was written (Power Profiler 4.4.1). */
export const LATEST_KNOWN_FIRMWARE = '1.2.4';

export function firmwareQuerySupported() {
	return typeof navigator !== 'undefined' && !!navigator.usb;
}

/** "power_profiler_kit_2 1.2.4-db16a94" -> { version, build, application } */
export function parseVersionString(text) {
	const clean = text.replace(/\0+$/, '').trim();
	const match = /^(?:(\S+)\s+)?(\d+\.\d+\.\d+)(?:[-+](\S+))?$/.exec(clean);
	if (!match) return { raw: clean, version: null, build: null, application: null };
	return { raw: clean, application: match[1] ?? null, version: match[2], build: match[3] ?? null };
}

export function compareVersions(a, b) {
	const pa = a.split('.').map(Number);
	const pb = b.split('.').map(Number);
	for (let i = 0; i < 3; i++) {
		if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
	}
	return 0;
}

export function rateFirmware(parsed) {
	if (!parsed.version) return { version: null, status: 'unknown', detail: parsed.raw || 'No version reported' };
	const order = compareVersions(parsed.version, LATEST_KNOWN_FIRMWARE);
	const build = parsed.build ? ` (build ${parsed.build})` : '';
	if (order < 0) {
		return { version: parsed.version, status: 'older', detail: `${parsed.version}${build}, ${LATEST_KNOWN_FIRMWARE} is known. From 1.2.4 on, the offset calibration of the regulator is applied properly.` };
	}
	return { version: parsed.version, status: order === 0 ? 'current' : 'newer', detail: `${parsed.version}${build}` };
}

/**
 * @param {boolean} interactive allow the browser's device chooser (needs a user
 *   gesture); without it only an instrument that was permitted before is used
 */
export async function queryFirmware({ interactive = false } = {}) {
	if (!firmwareQuerySupported()) throw new Error('This browser has no WebUSB, which is needed to read the firmware version.');
	const isPpk2 = (d) => d.vendorId === USB_VENDOR_ID && d.productId === USB_PRODUCT_ID;
	let device = (await navigator.usb.getDevices()).find(isPpk2);
	if (!device) {
		if (!interactive) return null;
		device = await navigator.usb.requestDevice({ filters: [{ vendorId: USB_VENDOR_ID, productId: USB_PRODUCT_ID }] });
	}
	return withTimeout(readVersion(device), TIMEOUT_MS);
}

async function readVersion(device) {
	await device.open();
	try {
		if (!device.configuration) await device.selectConfiguration(1);
		const trigger = device.configuration.interfaces.find((i) =>
			i.alternates.some(
				(a) =>
					a.interfaceClass === TRIGGER_CLASS &&
					a.interfaceSubclass === TRIGGER_SUBCLASS &&
					a.interfaceProtocol === TRIGGER_PROTOCOL,
			),
		);
		if (!trigger) throw new Error('The instrument has no version interface.');
		await device.claimInterface(trigger.interfaceNumber);
		try {
			const result = await device.controlTransferIn(
				{ requestType: 'class', recipient: 'interface', request: REQUEST_VERSION_STRING, value: 0, index: trigger.interfaceNumber },
				256,
			);
			if (result.status !== 'ok' || !result.data) throw new Error(`Version request failed (${result.status}).`);
			const text = new TextDecoder().decode(new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength));
			return rateFirmware(parseVersionString(text));
		} finally {
			await device.releaseInterface(trigger.interfaceNumber).catch(() => {});
		}
	} finally {
		await device.close().catch(() => {});
	}
}

function withTimeout(promise, ms) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('The instrument did not answer the version request.')), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
