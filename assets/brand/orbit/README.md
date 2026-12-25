# Pulse and Orbit · isolated motion study

This is the historical comparison. For the current interactive demo see [Today task orbit](../../../assistant/task-orbit.md).

From the repository root with the locked dependencies (including dev dependencies) installed:

```sh
mise exec -- node assets/brand/orbit/build.mjs > /tmp/manolo-orbit.html
mise exec -- node assets/brand/orbit/test.mjs
```

Open the generated file in a browser. No server, account, fonts or external requests needed. The template alone isn't the preview. The builder renders five synthetic snapshots from [Pulse](../../../assistant/plugin/pulse.tsx) with its real CSS module; only one is mounted at once. Choosing a sample restarts that SVG's CSS timelines, unlike a live React update. The test uses Playwright and chrome-headless-shell, or an absolute `ORBIT_BIN` override.

## Reference boundaries

- The earlier Today design used a 160 px Inspect activity button. Pulse layers a filled SVG portrait, blink, glint, dust and two gradient ribbons. CSS animates even at rest unless motion is reduced. Working adds flowing highlights; up to five lights per category indicate work, waiting and interruptions. See [styles](../../../assistant/plugin/pulse.module.css).
- Public Infinitary, [release still](https://github.com/infinitary-labs/infinitary-apps/blob/6fdfc1cc6c8cdb2b5a0f36083b5189f0283cc499/release-notes/pictures/crew-orbit-no-empty-seats-dark.webp), [Firstmate painter](https://github.com/infinitary-labs/infinitary-apps/blob/6fdfc1cc6c8cdb2b5a0f36083b5189f0283cc499/src/renderer/src/character/firstmatePainter.ts) and [crew formation](https://github.com/infinitary-labs/infinitary-apps/blob/6fdfc1cc6c8cdb2b5a0f36083b5189f0283cc499/docs/crew-orbits.md): luminous eyes in a fine angular cage with labelled companions. Canvas projects a tesseract; the state machine can flatten it into hexagons for listening or accelerate rotation and heat the wires for work. Roster-dependent orbits can counter-rotate without permanent guides. Source and still inspected, not a running build or a confirmed historical recording. No upstream geometry, artwork or code included.

## Integration

Orbit became the default in the Today button in assistant 0.11.0. Pulse was the comparison and canvas fallback. The rest of this section describes that version, not 0.16.0. Both the study and plugin use the same painter. The accessible name, action, nearby status and real counts are unchanged. No chat-row animation, pointer tracking, new statuses or model calls. Map nonzero counts independently: work speeds up the points and adds gold; waiting adds a ring; blocked adds a diamond. Without work either attention signal stops motion. The three points never represent three people or tasks. Consider stopping idle drift after one cycle for long sessions.

The Canvas 2D study projects a shallow hand-built face with perspective. Small rotations preserve surface order. Three points on two tilted circles cross the opaque mesh in separate far/near passes. This is not a free-rotation model. Cap redraw at 25 Hz and pixel ratio at two. Stop on pause, hidden tab, offscreen or reduced motion. In a component, scope selectors, use theme tokens, dispose observers/listeners and cancel the frame on unmount. Validate on real phones and profile painting and energy before adoption; the test measures JS submission time only. Contrast checks cover solid foreground colors against each sample background, not translucent construction lines.
