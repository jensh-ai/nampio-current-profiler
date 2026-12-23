# Working agreements

For everybody who changes this repository, with or without an AI assistant.
Read [docs/architecture.md](docs/architecture.md) first.

## Ground rules

- **No dependencies and no build step.** Plain ES modules that the browser
  loads directly. The same commit must work in ten years. `scripts/build-site.mjs`
  only copies files and stamps the version.
- English identifiers, comments, UI text, documents and commit messages.
- Indent with tabs (YAML: 2 spaces).
- Units are SI base units everywhere in the code: ampere, volt, second,
  coulomb. Convert only when reading a protocol or showing a number.
- Positions in a recording are sample indices, ranges are `[from, to)`.
- Lost samples are `NaN`. Never drop them, never replace them by zero.
- Text goes into the page with `el()` from `src/ui/dom.js`, never as HTML.

## Safety of the hardware

- Disconnecting leaves the output as it is. The app never switches it on by
  itself, except in demo mode and as ampere meter, where it only closes the
  path to an external supply.
- Refuse a voltage outside the limits, never clamp it silently.
- **Never send firmware or bootloader commands.** USB request `0x00` in
  `src/devices/ppk2/firmware.js` would reboot the PPK2 into its bootloader.
- Do not send opcodes marked *unverified* in the protocol document.

## Legal

- Do not copy code from Nordic's Power Profiler app. Its licence is not
  compatible with the GPL. Facts such as opcodes and formulas are fine;
  write the code yourself and document the facts in `docs/protocols/`.
- Do not disassemble Nordic's firmware and do not add firmware files.
- No Nordic logos, and no Nordic names in the name of the app.
- Contributions are licensed `GPL-3.0-only`.

## Where things go

| Change | Place |
| --- | --- |
| New instrument | `src/devices/<name>/`, entry in `src/devices/registry.js` |
| New measurement | `src/measure/`, entry in `src/measure/registry.js` |
| New file format | `src/io/`, `src/io/files.js` |
| New setting | `DEFAULTS` in `src/core/settings.js` |

Analysis code (`src/measure/*.js` except the registry) and protocol code do
not touch the DOM, so that they can be tested with Node.

## Before committing

- `npm test`
- If the interface changed, also the browser test. It needs Playwright and
  Chromium from outside the project:
  `NODE_PATH=$(npm root -g) node test/browser/run.mjs`, then look at the
  screenshots in `test/browser/out/`.
- Mark everything that was not checked on a real instrument as **unverified**.
- Decisions that somebody may want to revisit go into
  [docs/open-questions.md](docs/open-questions.md).
