# Architecture

```
 instrument ──USB──▶ transport ──bytes──▶ driver ──samples──▶ Decimator ──▶ Recording ──▶ chart
              (Web Serial or simulator)  (decode, calibrate)                 │   │       read-outs
                                                                             │   └─────▶ measurements
                                                                             └─▶ IndexedDB, files
```

| Path | Task |
| --- | --- |
| `src/main.js` | Connects everything; the only file that knows all parts |
| `src/core/recording.js` | Samples in memory with summaries for fast statistics |
| `src/core/storage.js` | Mirrors the current recording to IndexedDB |
| `src/core/settings.js` | Settings in localStorage |
| `src/devices/device.js` | Contract between the app and any instrument |
| `src/devices/ppk2/` | Protocol, driver, firmware query and simulator of the PPK2 |
| `src/transport/` | Byte streams |
| `src/measure/` | Analysis, and the panels that show it |
| `src/io/` | File formats |
| `src/ui/` | Chart, dialogs, DOM helpers |

## Demo mode

The demo is not a separate device. `Ppk2Simulator` takes the place of the
serial port and speaks the real protocol, including range switching and the
sample counter. Demo and tests therefore run through the same driver and
decoder as the hardware.

## Recording

Samples are stored in chunks of 262,144. Each chunk keeps minimum, maximum,
sum, count and logic levels for blocks of 64 and 4,096 samples and for itself.
`stats(from, to)` combines them and is exact; `bins()` reduces a range to one
value per pixel. Both take a few milliseconds even for ten minutes at full
rate. A sample needs about 5.6 bytes.

A recording ends at 100 million samples (40 million on devices with little
memory): nearly 17 minutes at 100 kS/s, or 27 hours at 1 kS/s.

## Trigger

`src/measure/trigger.js` searches the recording for crossings of a level after
a quiet time. It continues where it stopped, and skips blocks that cannot
contain a crossing. Trigger points are not stored; they are found again when a
recording is opened or a setting changes. `src/ui/trigger-bar.js` moves the
window to them. The trigger does not limit what is recorded.

While following, the window goes to a trigger point as soon as it is found and
then fills with the samples that arrive. The next jump waits until the window is
full, like the sweep of an oscilloscope.

## Persistence

Every two seconds the new part of the recording goes to IndexedDB. Only the
latest recording is kept. If storage fails, for example because it is full,
measuring continues and the user is told once. Two tabs share this storage;
the one that starts a recording last wins.

## Updates

The published site has a service worker that stores one complete version. A new
version is downloaded in the background and used only after the user agreed.
During development there is no service worker.
