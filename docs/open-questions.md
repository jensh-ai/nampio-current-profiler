# Open questions

Decisions that were made to get a first version running. Each works as it is;
each can be changed.

## To check with a real PPK2

1. Which of the two serial ports answers, and can the app tell them apart?
2. Does the browser get the firmware version over WebUSB on Linux while the
   serial port is open?
3. Do the averages agree with Nordic's app and with a precision resistor?
   One resistor per range, for example 1 MΩ, 10 kΩ, 1 kΩ, 100 Ω and 10 Ω at 3 V.
   The last one turns 0.9 W into heat, so use a power resistor.
4. Are samples lost during a long measurement, also in a background tab?
5. Does the automatic restart work when the stream dries up? Nordic describes
   this as a known problem on Linux.
6. Does Nordic's app open an exported `.ppk2` file?
7. Is the instrument quiet 120 ms after "stop sampling"?
8. Does the output stay on when the port is closed, and does `VDD` in the
   metadata follow a changed voltage? The app relies on both to reconnect
   without interrupting the target.

## Decided

- Disconnecting keeps the state of the output.
- The voltage limit is 3.3 V and can be raised in *Setup*.
- Readings below 0.2 µA are kept, not set to zero.
- On the logarithmic axis, everything at or below 100 nA, including zero and
  negative readings, is drawn in a separate strip. The numbers are not changed.
- There is a trigger with keys to jump between trigger points.

## Behaviour

| Decision | Reason | Alternative |
| --- | --- | --- |
| Saved voltage wins over the one stored in the PPK2 | Requested: settings are kept | Take the voltage of the instrument |
| Default rate 100 kS/s, end after 17 minutes | Nothing is missed | Lower rate, or drop the oldest data |
| Only the latest recording is kept in the browser | Simple, limited space | A list of recordings |
| Energy uses the last voltage of the recording | Simple | Account for changes in between |
| User gains are shown, not changed | Rarely needed | Editor in the calibration dialog |

## Not included yet

- Recording only around trigger points, to measure for days at full rate
- Editing and deleting markers
- Several base levels for *Above base load*
- Ideas for measurements: battery life, histogram of the current, comparison
  of two selections, charge per logic channel

## Project

- Licence GPL-3.0-only. The AGPL would also cover modified versions that are
  only offered as a website; the GPL does not.
- Is there a trademark on "Nampio"? Only GitHub, npm and the web were searched.
- Which Nordic forum post announces the project, and when?
