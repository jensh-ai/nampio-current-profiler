// Dialogs about the instrument and the app itself.
import { DEVICE_TYPES } from '../devices/registry.js';
import { LATEST_KNOWN_FIRMWARE } from '../devices/ppk2/firmware.js';
import { download } from '../io/files.js';
import { APP_VERSION, BUILD_ID, SOURCE_URL } from '../version.js';
import { dialog, el } from './dom.js';

export async function calibrationDialog(device) {
	const { calibration, calibrationWarnings = [], details, metadataText } = device.info;
	const rows = { r: 'R (Ω)', o: 'O', gs: 'GS', gi: 'GI', s: 'S', i: 'I', ug: 'UG' };
	const answer = await dialog('Calibration', [
		el('p', {}, 'Read from the instrument. It sends raw readings, the app converts them with these values. Range 1 is for the smallest currents.'),
		el('table', {},
			el('thead', {}, el('tr', {}, ['', 1, 2, 3, 4, 5].map((h) => el('th', {}, String(h))))),
			el('tbody', {}, Object.entries(rows).map(([key, label]) =>
				el('tr', {}, el('td', {}, label), calibration[key].map((v) => el('td', {}, String(Number(v.toPrecision(6)))))))) ),
		calibrationWarnings.length ? el('p', { class: 'note' }, 'Please check: ', calibrationWarnings.join('; '), '.') : null,
		el('p', { class: 'note' }, `Marked as calibrated: ${details.calibrated === null ? 'not reported' : details.calibrated ? 'yes' : 'no'}. Hardware: ${details.hardware ?? 'not reported'}.`),
	], [{ label: 'Close', value: null }, { label: 'Save backup', value: 'save', primary: true }]);
	if (answer === 'save') {
		const backup = { created: new Date().toISOString(), device: device.info.name, firmware: device.info.firmware?.version ?? null, metadata: metadataText, calibration };
		download(new Blob([JSON.stringify(backup, null, '\t')], { type: 'application/json' }), `ppk2_calibration_${backup.created.slice(0, 10)}.json`);
	}
}

export async function firmwareDialog(device) {
	const known = device.info.firmware;
	const answer = await dialog('Firmware version', [
		known ? el('p', {}, known.detail) : el('p', {}, 'The version is read over a second USB interface, so the browser asks once more for permission. Choose the PPK2 there.'),
		el('p', { class: 'note' }, `Newest version known to this app: ${LATEST_KNOWN_FIRMWARE}. Nampio only reads the version and never changes the firmware. To update, use Nordic's Power Profiler app.`),
	], [{ label: 'Close', value: null }, { label: known ? 'Read again' : 'Read version', value: 'read', primary: true }]);
	if (answer !== 'read') return;
	try {
		await device.queryFirmware({ interactive: true });
		if (!known) await firmwareDialog(device);
	} catch (error) {
		if (error.name === 'NotFoundError') return;
		const denied = error.name === 'SecurityError' || error.name === 'NetworkError';
		await dialog('Firmware version', [
			el('p', {}, `It could not be read: ${error.message}`),
			denied ? el('p', { class: 'note' }, 'On Linux the browser needs write access to the USB device. The project page describes the udev rule. Measuring works without it.') : null,
		]);
	}
}

export function aboutDialog() {
	const keys = [
		['Space', 'Start or stop'], ['O', 'Output on or off'], ['Drag', 'Scroll'], ['Middle button', 'Scroll, also while "Select" is on'], ['Shift + drag', 'Select a range'],
		['Wheel, + −', 'Zoom time'], ['Wheel or drag on the current axis', 'Zoom or move it; double-click for automatic'], ['Alt + wheel', 'Zoom current'], ['← →', 'Scroll'], ['0', 'Show everything'],
		['L', 'Follow live data'], ['M', 'Set a marker; drag its flag to move it, click to rename or delete'], ['T', 'Trigger on or off'], ['P, N', 'Previous or next trigger point; drag the T at the upper edge to choose its place in the window'], ['F', 'Full screen'], ['Double-click', 'Zoom to the selection, or show everything'],
	];
	return dialog(`Nampio ${APP_VERSION}`, [
		el('p', {}, `A current profiler that runs in the browser. Supports: ${DEVICE_TYPES.map((d) => d.label).join(', ')}. All data stays on this computer.`),
		el('dl', {}, keys.flatMap(([key, text]) => [el('dt', {}, key), el('dd', {}, text)])),
		el('p', { class: 'note' }, 'Touch: drag scrolls, two fingers zoom, touch and hold selects.'),
		el('p', {}, el('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener' }, 'Source code'), `, build ${BUILD_ID}, licence GPL-3.0-only.`),
		el('p', { class: 'note' }, 'Nampio is an independent project. It is not affiliated with, endorsed by, or sponsored by Nordic Semiconductor ASA. Product names are trademarks of their owners and are used only to describe compatibility.'),
	]);
}
