# PPK2 serial protocol

Nordic does not document this protocol. This description was written for
interoperability from public sources: the source code of Nordic's own
[Power Profiler app](https://github.com/NordicSemiconductor/pc-nrfconnect-ppk)
and the independent drivers
[ppk2-api-python](https://github.com/IRNAS/ppk2-api-python) and
[ppk2-rs](https://github.com/hdoordt/ppk2-rs). The firmware was not analysed.

**Verification:** the decoder agrees with ppk2-api-python on a simulated
stream of 500,000 samples (relative difference below 1e-7). Nothing here has
been checked on a real instrument by this project yet.

## Connection

| | |
| --- | --- |
| USB | vendor `0x1915`, product `0xC00A` |
| Port | CDC ACM; the baud rate has no effect, 115200 is used |
| Ports | two with the same name, only one answers |
| DTR | set it, some hosts do not do so by themselves |

Commands are one opcode byte followed by arguments. There is no framing, no
checksum and no acknowledgement. Only `METADATA_GET` is answered.

## Commands

| Opcode | Name | Arguments | Used here |
| --- | --- | --- | --- |
| `0x06` | start sampling | – | yes |
| `0x07` | stop sampling | – | yes |
| `0x0C` | output | `0` off, `1` on | yes |
| `0x0D` | regulator voltage | millivolt, 16 bit, **high byte first**, 800 to 5000 | yes |
| `0x11` | mode | `1` ampere meter, `2` source meter | yes |
| `0x19` | get metadata | – | yes |
| `0x20` | reset | – | no, unverified |
| `0x25` | set user gain | range `0`–`4`, float32 little-endian | no, unverified |
| `0x01`, `0x03`, `0x05` | trigger, trigger window, single trigger | ? | no, unverified |
| `0x0E`, `0x0F` | range switch points | ? | no, unverified |
| `0x12` | user resistors | ? | no, unverified |
| `0x15`, `0x16` | spike filter on, off | – | no, unverified |

Known from the sources as names without a function in the firmware: `0x02`,
`0x04`, `0x08`, `0x09`.

In ampere-meter mode "output on" closes the path from VIN to VOUT. The
regulator voltage should then be set to the voltage of the external supply,
because the calibration depends on it.

Recommended order: stop sampling, wait until the line is quiet, get metadata,
voltage, output off, mode, and only then output on. A PPK2 that was left
sampling keeps sending; the metadata text then follows binary data.

## Metadata

An ASCII text with one `KEY: value` per line, terminated by `END`:

```
Calibrated: 1
R0: 1003.3506
...
UG4: 1.00
HW: 0
IA: 56
mode: 2
VDD: 3000
END
```

| Key | Meaning |
| --- | --- |
| `Calibrated` | flag; its exact meaning is unknown |
| `R0`…`R4` | shunt in ohm; nominal 1031.64, 101.65, 10.15, 0.94, 0.043 |
| `O0`…`O4` | ADC offset in counts |
| `GS0`…, `GI0`… | square and linear gain |
| `S0`…, `I0`… | offset per volt of supply, constant offset |
| `UG0`…`UG4` | user gain, 1 by default |
| `HW`, `IA` | hardware information, meaning unknown |
| `mode` | mode when the text was made |
| `VDD` | regulator voltage in millivolt |

Values can be `-nan` when they were never written, and there are reports of
instruments with zero resistors. **Zero is ambiguous:** Nordic's app replaces
every zero by its default, which is 1 for `GS`, `GI` and `UG`. This project and
ppk2-api-python use a zero as reported, except for resistors and, only here,
for `GI` and `UG`. The difference concerns `GS` and is below 0.1 % in the
smallest range.

## Samples

100,000 per second, each a 32-bit little-endian word:

| Bits | Content |
| --- | --- |
| 0–13 | ADC value |
| 14–16 | range, 0 (smallest currents) to 4 |
| 17 | unused |
| 18–23 | counter, increments by one and wraps at 64 |
| 24–31 | logic channels D0–D7 |

Samples can be split across USB packets. A jump of the counter means lost
data; a loss of a multiple of 64 samples cannot be detected.

Conversion, with the values of the sample's range and the supply `Vdd` in volt:

```
x       = (ADC * 4 - O) * (1.8 / 163840) / R
current = UG * (x * (GS * x + GI) + S * Vdd + I)      ampere
```

### Range switching

The readings after a change of range are disturbed. Nordic's app replaces
three samples by an exponential moving average, with a weight of 0.18 for new
values, or 0.06 in range 4, where the first two readings do not enter the
average at all. Nampio does the same by default; it can be switched off under
*Setup*. A real peak right after a range change is flattened by it.

Nordic's app also sets readings below 0.2 µA to zero. Nampio keeps them,
including small negative values, because cutting them off would shift the
average of a noisy signal near zero.

## Firmware version

It is not part of the metadata. The instrument has a vendor-specific USB
interface (class `0xFF`, subclass `0x01`, protocol `0x01`), described in the
[nRF5 SDK](https://docs.nordicsemi.com/bundle/sdk_nrf5_v16.0.0/page/lib_dfu_trigger_usb.html)
as *DFU Trigger Library*:

| Request | Direction | Content |
| --- | --- | --- |
| `0x08` | class, interface, IN | version, e.g. `power_profiler_kit_2 1.2.4-db16a94` |
| `0x07` | class, interface, IN | structure with memory and version data, not used |
| `0x00` | – | **reboots into the bootloader, never send it** |

Nordic's app 4.4.1 ships firmware 1.2.4. According to its change log, this is
the first version that applies the offset calibration of the regulator properly.
