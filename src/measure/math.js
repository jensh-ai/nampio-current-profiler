// Small numeric helpers shared by the measurements.
export function median(values) {
	const sorted = Float64Array.from(values).sort();
	const n = sorted.length;
	if (n === 0) return NaN;
	const k = n >> 1;
	return n % 2 ? sorted[k] : (sorted[k - 1] + sorted[k]) / 2;
}

/** Value below which the fraction q of the data lies. */
export function quantile(values, q) {
	const sorted = Float64Array.from(values).sort();
	return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : NaN;
}

/** Robust standard deviation from the median absolute deviation. */
export function robustSigma(values, center = median(values)) {
	return 1.4826 * median(Float64Array.from(values, (v) => Math.abs(v - center)));
}
