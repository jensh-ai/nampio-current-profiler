// CSV export with the same columns as Nordic's app, so existing scripts work.
const ROWS_PER_PART = 1 << 16;

export function exportCsv(recording, { from = 0, to = recording.length, logic = true } = {}) {
	const parts = [];
	const header = ['Timestamp(ms)', 'Current(uA)'];
	if (logic) for (let n = 0; n < 8; n++) header.push(`D${n}`);
	parts.push(`${header.join(',')}\n`);
	const channels = Array.from({ length: 256 }, (_, v) => Array.from({ length: 8 }, (_, n) => (v >> n) & 1).join(','));
	const msPerSample = 1000 / recording.sampleRate;
	const digits = Math.max(0, Math.ceil(-Math.log10(msPerSample) - 1e-9));
	for (let start = from; start < to; start += ROWS_PER_PART) {
		const data = recording.slice(start, Math.min(to, start + ROWS_PER_PART));
		let text = '';
		for (let k = 0; k < data.current.length; k++) {
			const v = data.current[k];
			text += ((start + k) * msPerSample).toFixed(digits) + ',' + (v === v ? Number((v * 1e6).toPrecision(6)) : '');
			if (logic) text += ',' + channels[data.logic[k]];
			text += '\n';
		}
		parts.push(new Blob([text])); // keeps the text out of the script heap
	}
	return new Blob(parts, { type: 'text/csv' });
}

/** Rough file size, to warn before writing something enormous. */
export function estimateCsvSize(samples, logic = true) {
	return samples * (logic ? 34 : 18);
}
