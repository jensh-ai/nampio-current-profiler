// Choosing the right reader for a file, and handing files to the browser.
import { exportNampio, importNampio } from './nampio.js';
import { exportPpk2, importPpk2 } from './ppk2file.js';

export const IMPORT_ACCEPT = '.nampio,.ppk2';

export async function importFile(file) {
	if (/\.ppk2$/i.test(file.name)) return importPpk2(file);
	if (/\.nampio$/i.test(file.name)) return importNampio(file);
	// Phones and mail programs like to rename files, so look at the content.
	try {
		return await importNampio(file);
	} catch {
		return importPpk2(file);
	}
}

export { exportNampio, exportPpk2 };

export function download(blob, name) {
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function fileName(recording, extension) {
	const date = new Date(recording.meta.startTime ?? Date.now());
	const pad = (n) => String(n).padStart(2, '0');
	const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
	return `nampio_${stamp}.${extension}`;
}
