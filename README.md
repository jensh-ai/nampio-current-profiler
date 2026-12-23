# Nampio

A current profiler that runs in the browser. It measures with the Nordic
Power Profiler Kit II (PPK2) and is built so that other instruments can follow.

**Open the app: <https://jensh-ai.github.io/nampio-current-profiler/>**

![Nampio showing a simulated wireless sensor node](docs/screenshot.png)

Nothing to install, no account, no telemetry. All data stays on your computer.
The app works offline after the first visit and never updates itself without
asking.

> **Status:** early version. Everything is tested against a simulated PPK2,
> and first tests with a real one were successful. Compare important results
> with a second method.

## What it does

- Source meter and ampere meter, voltage, output switch
- 100,000 samples per second, eight logic channels, lost samples are shown
- Average, maximum, minimum, charge and energy of the window and of a selection
- **Above or below base load:** charge of a peak or a dip, height of a step
- **Periodic events:** finds recurring events and measures period, jitter,
  length and charge, even if several kinds overlap.
  The threshold is found automatically or dragged in the chart.
- **DC meter:** the present current and how much it varies, also
  without a recording
- **Histogram:** how long each current flows, in the selection or the window,
  with cursors for the share of time between two currents
- **Trigger** on rising, falling or both edges of the current or a logic
  channel: jump from one trigger point to the next and skip long sleep phases,
  keep the latest one in view at a place of your choice, or stop after one
- Live view, zoom and scroll both axes with mouse, track pad and touch, overview
  of the whole recording, logarithmic axis, markers, full screen
- The current recording is kept in the browser and survives a reload, and
  *Start* continues it until you choose *File, New*
- Opens and saves its own files and the `.ppk2` files of Nordic's app, and opens
  the `.ppk` files of its older versions; CSV and PNG export
- Shows the firmware version and the calibration values, with backup.
  It never changes the firmware.
- Demo mode without any hardware

## Requirements

A desktop browser with Web Serial: current Chrome, Edge, Opera or Firefox.
Phones and tablets can run the demo and open recordings. Reading the firmware
version also needs WebUSB, which Firefox does not have.

### Linux

The browser needs access to the instrument. Create
`/etc/udev/rules.d/70-ppk2.rules`:

```
SUBSYSTEM=="tty", ATTRS{idVendor}=="1915", ATTRS{idProduct}=="c00a", TAG+="uaccess", ENV{ID_MM_DEVICE_IGNORE}="1"
SUBSYSTEM=="usb", ATTR{idVendor}=="1915", ATTR{idProduct}=="c00a", TAG+="uaccess"
```

Then run `sudo udevadm control --reload` and plug the instrument in again. The
first line is for measuring, the second only for reading the firmware version.
Browsers installed as Snap or Flatpak may need additional permissions.

### Connecting

The PPK2 offers two serial ports with the same name, and only one of them
answers. If the app says so, connect again and pick the other one.

Disconnecting or closing the page leaves the output as it is, so a target can
keep running. After reconnecting, the app shows `?` then, because the PPK2
cannot tell its state. In all other cases the output is off after connecting,
so that a saved voltage does not reach the wrong target. The voltage is limited
to 3.3 V until you raise the limit under *Setup*.

## Development

No build step and no dependencies. Node.js 22 is used for tests and a small
server:

```
npm start        # http://localhost:8000/
npm test
```

| Document | Content |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Structure and data flow |
| [docs/adding-a-device.md](docs/adding-a-device.md) | Supporting another instrument |
| [docs/adding-a-measurement.md](docs/adding-a-measurement.md) | Writing a measurement panel |
| [docs/protocols/ppk2-serial.md](docs/protocols/ppk2-serial.md) | The serial protocol of the PPK2 |
| [docs/protocols/file-formats.md](docs/protocols/file-formats.md) | `.nampio`, `.ppk2` and `.ppk` files |
| [CLAUDE.md](CLAUDE.md) | Working agreements, for people and for AI assistants |

Contributions are welcome.

## Licence

Copyright (C) 2026 Jens Hauke and contributors.

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU General Public License as published by the Free Software
Foundation, **version 3 of the License only** (`GPL-3.0-only`). It is
distributed without any warranty. See [LICENSE](LICENSE).

Nampio is an independent project. It is not affiliated with, endorsed by, or
sponsored by Nordic Semiconductor ASA. Nordic Semiconductor, nRF and other
product names are trademarks of their respective owners and are used only to
describe compatibility.
