# Tasks redesign — browser evidence

Synthetic screenshots of the implemented Next workspace (no owner data), captured from a production `next build` export
served by the real relay, in headless Chrome at 1280×980 and 420×980. The worker fixture is shaped like the real
projections: four Active rows (running, waiting with an open owner question, blocked running, scheduled), three History
rows, a detail with 14 progress notes and one answered/delivered item, live tool slots, and recorded usage/context.

| File | Shows |
| --- | --- |
| `active-1280.png` | Compact Active rows: state badge, Blueprint, one activity line, Quick view closed. |
| `detail-1280.png` | List beside the selected detail at 1280: Back, heading and state, facts, current activity, Timeline. |
| `detail-420.png` | Phone drill-in: list and filters out of the surface, no horizontal scroll, Back restored. |
| `active-420.png` | Phone list: two-up Status/Blueprint, full-width Search, 44px controls, no horizontal scroll. |

The automated checks live in `test/next-workspace.test.mjs` (three Tasks browser cases) and
`test/workspace-freshness-*.test.mjs`; they assert the behaviour, not the pictures.
