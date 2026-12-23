# Adding a measurement

A measurement has two parts:

1. **Analysis** in `src/measure/<name>.js`: a function that takes a
   `Recording` and a range and returns plain numbers in SI base units. No DOM
   access. Add tests with a synthetic signal to `test/measure.test.js`.
2. **Panel** in `src/measure/registry.js`: an entry in `MEASUREMENTS`. The
   *Measure* menu is built from this list.

```js
function examplePanel(host) {
	const body = el('div');
	return {
		body,
		update({ recording, from, to, source, chargeInAh }) {
			const s = recording.stats(from, to);
			body.replaceChildren(el('div', { class: 'tiles' }, tile('Crest factor', siParts(s.max / s.mean, ''))));
			return []; // overlays for the chart
		},
	};
}
```

`update()` runs whenever the range changes and about twice per second while
measuring. The range is the selection if there is one, otherwise the window;
`source` tells which. Values may be replaced on every update, but create buttons
and inputs only once: a button that is replaced while it is pressed gets no click. Call `host.refresh()` after an option of the panel has
changed.

A panel that shows the running signal instead of the recording sets `live` and
implements `samples()` and `reset()`, see the DC meter. The instrument then
measures as long as the panel is open.

Useful methods of `Recording`:

| Method | Result |
| --- | --- |
| `stats(from, to)` | exact `min`, `max`, `mean`, `charge`, `seconds`, `lost` |
| `bins(from, to, size, true)` | arrays `min`, `max`, `mean` per `size` samples |
| `energy(from, to)` | energy with the voltage of each part, see `energyTile()` |
| `at(index)`, `slice(from, to)` | single samples, copies |

Do not loop over all samples of a long range; reduce it with `bins()` first
and refine where needed, as `periodic.js` does.

Overlays: `{ type: 'line', points }`, `{ type: 'level', value, label }`,
`{ type: 'spans', spans }`, `{ type: 'areas', areas }`,
`{ type: 'delta', places, lines }`, see `#drawOverlay` in `src/ui/chart.js`.
A level with `letter` and `onDrag(value)` gets a handle at the right edge of the
chart; use a letter that no other panel uses.
