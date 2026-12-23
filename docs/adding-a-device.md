# Adding a device

1. Create `src/devices/<name>/` with a class that extends `Device` from
   `src/devices/device.js`. That file documents the contract.
2. Describe the instrument in `capabilities`. Leave out what does not exist, e.g.
   `voltage` or `modes`; they stay `null` or empty.
3. Emit `samples` with `{ current, logic }`: a `Float32Array` in **ampere**
   and a `Uint8Array` of equal length, at the constant rate given by
   `capabilities.sampleRate`. Fill gaps with `NaN` (logic 0), so that the
   time axis stays right.
4. `close()` must leave the output as it is, and must not throw if the instrument
   is already gone.
5. Add an entry to `DEVICE_TYPES` in `src/devices/registry.js`.

Keep three things apart, as in `src/devices/ppk2/`: encoding and decoding
(pure functions), the driver (sequence and state) and the transport (bytes).
Then write a simulator with the interface of a transport. It makes tests
possible for everybody who does not own the instrument.

A transport has `open()`, `close()`, `write(bytes)` and calls `onData(bytes)`
and `onClose(reason)`.

Every wait for an answer needs a timeout. Describe the protocol in
`docs/protocols/` and mark what is not verified.

**Known limit:** the control strip always shows the voltage and the output
key. An instrument without them needs a small change in `renderDevice()` in
`src/main.js`.
