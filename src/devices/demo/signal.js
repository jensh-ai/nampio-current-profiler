// Current profile of an imaginary battery-powered sensor node:
//   - deep sleep at about 2 µA
//   - Bluetooth LE advertising every 250 ms (three radio peaks)   logic D0
//   - a sensor reading every 2 s                                   logic D1
//   - a cellular upload every 15 s                                 logic D2
//   - D3 is a 10 Hz clock
const smooth = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

/** Small, fast and reproducible noise source with zero mean. */
function noiseSource(seed = 1) {
	let state = seed >>> 0;
	const uniform = () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
	return () => uniform() + uniform() + uniform() - 1.5;
}

export function sensorNode(seed) {
	const noise = noiseSource(seed);
	return (t, volt) => {
		const boost = 3 / volt; // the regulators draw constant power when active
		let ampere = 2.1e-6 + 0.12e-6 * noise();
		let logic = (t * 10) % 1 < 0.5 ? 8 : 0;

		if (t < 0.03) {
			// Inrush into the decoupling capacitors, then the boot code runs.
			ampere += 0.12 * Math.exp(-t / 0.0006) * (volt / 3) + 3.1e-3 * boost;
		}

		const adv = (t % 0.25) * 1000; // ms into the advertising interval
		if (t > 0.03 && adv < 4.2) {
			logic |= 1;
			ampere += (1.6e-3 + 0.05e-3 * noise()) * smooth(adv / 0.3) * smooth((4.2 - adv) / 0.3) * boost;
			for (const start of [1.0, 2.0, 3.0]) {
				const p = adv - start;
				if (p > 0 && p < 0.55) ampere += (p < 0.37 ? 5.3e-3 : 4.4e-3) * smooth(p / 0.04) * boost;
			}
		}

		const sense = (t - 0.6) % 2;
		if (t > 0.6 && sense < 0.045) {
			logic |= 2;
			ampere += (0.85e-3 + 0.02e-3 * noise()) * smooth(sense / 0.001) * boost;
		}

		const upload = (t - 3.4) % 15;
		if (t > 3.4 && upload < 1.3) {
			logic |= 4;
			const slot = (upload * 1000) % 40;
			const transmitting = upload > 0.25 && upload < 1.05 && slot < 11;
			ampere += (upload < 1.05 ? 24e-3 : 6e-3) * smooth(upload / 0.004) * smooth((1.3 - upload) / 0.02) * boost;
			if (transmitting) ampere += (135e-3 + 2e-3 * noise()) * smooth(slot / 0.3) * smooth((11 - slot) / 0.3) * boost;
		}
		return { ampere: Math.max(0, ampere), logic };
	};
}
