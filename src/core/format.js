// Number formatting for instrument read-outs. All values are SI base units.
const PREFIXES = [
	{ factor: 1e6, symbol: 'M' },
	{ factor: 1e3, symbol: 'k' },
	{ factor: 1, symbol: '' },
	{ factor: 1e-3, symbol: 'm' },
	{ factor: 1e-6, symbol: 'µ' },
	{ factor: 1e-9, symbol: 'n' },
	{ factor: 1e-12, symbol: 'p' },
];

export function pickPrefix(value) {
	const magnitude = Math.abs(value);
	if (!(magnitude > 0) || !Number.isFinite(magnitude)) return PREFIXES[2];
	// 0.9995 keeps "999.96 µ" from being printed as "1000 µ"
	return PREFIXES.find((p) => magnitude >= p.factor * 0.9995) ?? PREFIXES.at(-1);
}

/** Split a value into a number string with fixed significant digits and a unit. */
export function siParts(value, unit, digits = 4) {
	if (value === null || value === undefined || !Number.isFinite(value)) return { number: '–', unit };
	if (value === 0) return { number: '0', unit };
	const prefix = pickPrefix(value);
	const scaled = value / prefix.factor;
	const integerDigits = Math.max(1, Math.floor(Math.log10(Math.abs(scaled)) + 1e-9) + 1);
	return {
		number: scaled.toFixed(Math.max(0, digits - integerDigits)),
		unit: prefix.symbol + unit,
	};
}

export function si(value, unit, digits = 4) {
	const parts = siParts(value, unit, digits);
	return `${parts.number} ${parts.unit}`;
}

/** Duration in seconds, from microseconds up to days. */
export function durationParts(seconds, digits = 4) {
	if (!Number.isFinite(seconds)) return { number: '–', unit: 's' };
	if (Math.abs(seconds) < 60) return siParts(seconds, 's', digits);
	const total = Math.round(seconds);
	const pad = (n) => String(n).padStart(2, '0');
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h > 0
		? { number: `${h}:${pad(m)}:${pad(s)}`, unit: 'h' }
		: { number: `${m}:${pad(s)}`, unit: 'min' };
}

export function duration(seconds, digits = 4) {
	const parts = durationParts(seconds, digits);
	return `${parts.number} ${parts.unit}`;
}

/** Charge is shown in coulomb for short events and in ampere hours on request. */
export function chargeParts(coulomb, inAmpereHours = false, digits = 4) {
	return inAmpereHours ? siParts(coulomb / 3600, 'Ah', digits) : siParts(coulomb, 'C', digits);
}

export function bytes(n) {
	if (n < 1e3) return `${n} B`;
	if (n < 1e6) return `${(n / 1e3).toFixed(0)} kB`;
	if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`;
	return `${(n / 1e9).toFixed(2)} GB`;
}
