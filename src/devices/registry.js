// All instruments the app can talk to. To add one, implement Device (see
// device.js) and list it here; the connect menu is built from this array.
import { WebSerialTransport, webSerialSupported } from '../transport/webserial.js';
import { Ppk2 } from './ppk2/driver.js';
import { Ppk2Simulator, SIMULATED_METADATA } from './ppk2/simulator.js';
import { USB_PRODUCT_ID, USB_VENDOR_ID, parseMetadata } from './ppk2/protocol.js';
import { sensorNode } from './demo/signal.js';

const PPK2_FILTERS = [{ usbVendorId: USB_VENDOR_ID, usbProductId: USB_PRODUCT_ID }];

/**
 * Entry: {
 *   id, label, hint,
 *   available()     false or a string with the reason if it cannot be used here
 *   connect()       returns an unopened Device; runs inside a user gesture
 *   known()         optional, devices the user permitted before, best guess
 *                   first; a PPK2 shows up with two ports and only one answers
 * }
 */
export const DEVICE_TYPES = [
	{
		id: 'ppk2',
		label: 'Nordic PPK2',
		hint: 'Power Profiler Kit II over USB',
		available: () =>
			webSerialSupported() ||
			(globalThis.isSecureContext === false
				? 'Web Serial needs https:// or localhost.'
				: 'This browser has no Web Serial. Use a current Chrome, Edge or Firefox on a computer.'),
		connect: async () => new Ppk2(await WebSerialTransport.request(PPK2_FILTERS)),
		known: async () => (await WebSerialTransport.permitted(PPK2_FILTERS)).map((transport) => new Ppk2(transport)),
	},
	{
		id: 'demo',
		label: 'Demo',
		hint: 'Simulated PPK2 with a wireless sensor node',
		available: () => true,
		connect: async () =>
			new Ppk2(new Ppk2Simulator(sensorNode(), parseMetadata(SIMULATED_METADATA).calibration), { name: 'Demo', simulated: true }),
	},
];

export const deviceType = (id) => DEVICE_TYPES.find((type) => type.id === id);
