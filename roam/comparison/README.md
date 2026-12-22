# R1 stock Infinitary offline baseline

This folder records which existing stock Infinitary offline checks can supply the
[Infinitary side of R1](../../docs/roam-plan.md#r1--try-the-integrated-product).
It reuses existing tests only; it does not add benchmarks or run accounts, network, models or pods.

| R1 scenario | Reusable stock Infinitary material | Status here |
| --- | --- | --- |
| Simple question and shopping | `test/infinitary-provider.test.mjs` (quick answer, project read/card); stock app recipe in `pilots/infinitary/offline/README.md` | Provider baseline run; stock app and shopping unsupported |
| Family scheduling | `test/infinitary-scheduling*.test.mjs`, `test/infinitary-preference.test.mjs`; `pilots/infinitary/scheduling.md` | Baseline run over mock AXI/relay, not stock app |
| Small fix | No matching offline stock scenario | Unsupported |
| Workstation and mobile | Manual `pilots/infinitary/devices.md` and `offline/desktop.md` trials | Unsupported offline |
| Plugin maintenance | No stock Infinitary scenario | Unsupported |
| Longer engineering assignment | No matching offline stock scenario | Unsupported |
| Recovery | Manual `pilots/infinitary/offline/README.md` restart/card recipe; synthetic `test/infinitary-bridge.test.mjs`, `test/infinitary-effect.test.mjs` | Not run in this baseline |

Run the repeatable adapter from the repository root:

```sh
node roam/comparison/baseline.mjs
```

It runs the two existing test files/groups above and writes `.check/roam/baseline.json`. The scheduling command
matches the documented `node --test test/infinitary-scheduling*.test.mjs test/infinitary-preference.test.mjs`.
The 37 scheduling checks and 2 provider checks are stock-side synthetic evidence, not productivity measurements.
The stock app end-to-end offline recipe requires the pinned amd64 `.deb`, rootless Podman and a one-time GUI enable;
it was not run because it needs pods/assets outside this baseline. Candidate Roam checks are not included here.
