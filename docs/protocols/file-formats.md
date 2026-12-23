# File formats

## `.nampio`

A ZIP archive (deflate) with three files:

| File | Content |
| --- | --- |
| `recording.json` | header, see below |
| `current.f32` | one little-endian float32 per sample, in ampere; `NaN` = lost |
| `logic.u8` | one byte per sample, bit *n* = channel D*n* |

```json
{
	"format": "nampio-recording",
	"formatVersion": 1,
	"samples": 1052700,
	"lost": 0,
	"meta": {
		"sampleRate": 100000,
		"startTime": 1766458800000,
		"voltage": 3,
		"mode": "source",
		"device": { "name": "PPK2", "simulated": false, "firmware": "1.2.4" },
		"calibration": { "r": [], "gs": [], "gi": [], "o": [], "s": [], "i": [], "ug": [] }
	},
	"events": [{ "index": 42000, "type": "marker", "label": "M1" }]
}
```

`startTime` is in milliseconds since 1970. Event types are `marker`, `voltage`,
`output` and `append` (a later measurement starts here). An `output`
event has the voltage as label, or that the output is off; the first is at 0.
`meta.voltage` is the
voltage at the start; an event with a number in `volt` changes it from there on, 0 while the output is
off.
The first versions wrote no `volt`, and the last voltage to `meta.voltage`. Readers must ignore fields they do not know. `formatVersion`
changes only if old readers would misinterpret the file.

With NumPy:

```python
import json, zipfile
import numpy as np

with zipfile.ZipFile("recording.nampio") as z:
	header = json.loads(z.read("recording.json"))
	current = np.frombuffer(z.read("current.f32"), "<f4")	# ampere
	logic = np.frombuffer(z.read("logic.u8"), "u1")
time = np.arange(len(current)) / header["meta"]["sampleRate"]
```

## `.ppk2`

Written by Nordic's Power Profiler app, version 4. A ZIP archive:

| File | Content |
| --- | --- |
| `metadata.json` | `{ "metadata": { "samplesPerSecond", "startSystemTime" }, "formatVersion": 2 }` |
| `session.raw` | 6 bytes per sample: float32 in **microampere**, then uint16, both little-endian |
| `minimap.raw` | JSON with a minimum/maximum overview; the app needs it |

The 16 bits hold two per channel, channel 0 in the lowest: `01` low, `10`
high, `11` both within the averaging time of this sample.

`minimap.raw`: `data.min` and `data.max` are lists of at most 10,000 points
`{ x, y }`, `x` in microseconds and `y` in nanoampere, not below 200.
`numberOfTimesToFold` is the number of samples per point, a power of two.

Files written by Nampio have not been opened in Nordic's app yet:
**unverified**.

## `.ppk`

Written by older versions of the app, before version 4. Nampio only reads it.
The facts come from one file (2022, 100 kS/s, `version` 1). The whole file is one
raw deflate stream (RFC 1951) without a header:

| Part | Content |
| --- | --- |
| BSON document | state of the app, see below |
| uint32, then as many bytes | float32 in **microampere** for each place in the buffer |
| uint32, then as many bytes | uint16 for each place, two bits per channel as in `.ppk2` |

Everything is little-endian. The app saved its complete ring buffer, no matter
how much was used; a file of 3 MB can unpack to 750 MB. Unused places are `NaN`
with the bits 0. In the document, `options` has what is needed:

| Field | Meaning |
| --- | --- |
| `samplesPerSecond`, `samplingTime` | rate, and its inverse in microseconds |
| `index` | place for the next sample; before it lies the newest one |
| `timestamp` | duration in microseconds, also of samples already overwritten |

If `timestamp` is as long as the buffer or longer, the oldest sample is at `index`:
**unverified**, as are files of the first PPK. There is no start time and no
voltage.
