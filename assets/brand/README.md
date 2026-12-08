# Brand assets

The Manolo icon. `icon.svg` is what everything else derives from — the browser favicon, the app-icon
tile, and the in-app brand mark.

## Files

| File | What it is |
| --- | --- |
| `source-2048.jpg` | The original generated artwork, 2048×2048, with its surrounding circle intact. The record; never edited. |
| `icon-2048.png` | The same artwork with the circle removed, lossless, on its flat teal field. |
| `icon.jpg` | `icon-2048.png` at quality 88, for where a lossless PNG is too heavy. |
| `icon-transparent.png` | The face alone on a transparent field, for compositing over a dark or light surface. |
| `icon-wire.svg` | First hand trace of the line art, kept as an intermediate. |
| `icon-wire-ears.svg` | The same trace with the ear interiors added. `icon.svg` derives from this. |
| `icon-wire-2048.png` | A 2048 px render of the trace, for comparison against the artwork. |
| `icon.svg` | The icon: one filled path, `currentColor`, 24-unit viewBox. |
| `icon-tile.svg` | `icon.svg` on the teal app-icon tile, fixed brand colours. Used for the favicon and app icon. |

`icon.svg` carries `fill="currentColor"` so in-app use recolours with the theme; `icon-tile.svg` has
fixed colours because a favicon cannot inherit the page's palette.

## How the circle was removed

The circle is a navy ring at radius 876–894 px from the image centre. It is the same navy as all the
line art, so a colour key cannot isolate it. Instead the annulus `840 ≤ r ≤ 930` is flat-filled with
the background colour (`#7abac6`), which the source uses everywhere outside the artwork — the face's
outermost ink stops at r≈727, so the band never touches the drawing.

`icon-transparent.png` is a flood fill from the corner with an 8% tolerance. The fill is bounded by
the lens ring, so the lens interior keeps its alpha.

## How `icon.svg` was derived

Traced from the artwork in Inkscape (`icon-wire.svg`), then given ear interiors
(`icon-wire-ears.svg`). That trace is a filled-region trace: solid shapes where the artwork is dark,
holes where it is light.

Two things have to be done to the trace before it is usable, both because the artwork is placed
outside its own viewBox in the traced files — as saved, both of them render completely blank in rsvg
and Inkscape:

1. The content bounding box is recomputed from the path (relative commands resolved, control points
   included) and the path is re-emitted against a square `0 0 24 24` viewBox, fitted to a 21-unit box
   and centred. No flip is applied: reversing the y axis would reverse every subpath's winding and
   fill in the holes the trace depends on.
2. The stray `g transform` translate in the first trace is folded into the coordinates.

The result is one path of 11 subpaths, ~6.8 KB, with `fill-rule="nonzero"` — the subpath directions
carry the holes (the face interior, the eye glints, the lens, the ear interiors).

## The favicon

`web/assets/manolo-icon.png` is a 64 px render of `icon-tile.svg`; regenerate it with
`rsvg-convert -w 64 -h 64 assets/brand/icon-tile.svg -o web/assets/manolo-icon.png` whenever the mark
changes. `web/app/layout.tsx` imports it so the bundler emits it under `_next/static/media/`, which is
the only place it can live: a packaged workspace ships `index.html` and `_next/static/**` and nothing
else, so an icon at the export root would be unreachable. Serving it that way is why the artifact's
typed table (`src/workspace-release.mjs`) admits raster images at all — deliberately not SVG, which
is an image format that can carry script.

## Known limitation

A mark at this level of detail does not resolve below about 32 px: at 16 px the internal contours
close up and it reads as a silhouette. A simplified small-size mark (moustache plus monocle) was
explored and dropped for now; the favicon simply uses this mark and is accepted as a smudge at the
smallest sizes. That work can be picked up later without touching anything above.

## Provenance

Generated with Gemini (the file arrived named `Gemini_Generated_Image_hybsgghybsgghybs.jpeg`),
2048×2048, sRGB. The generating prompt is not recorded here.
