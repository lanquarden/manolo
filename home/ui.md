# Manolo Home web facet

Mount `home/plugin`; the app opens at `/?app=manolo.home.start`.
It polls `Home.read` every 2 seconds, never submits to a session and only
mutates from explicit button presses. The status badge, section heading,
offer and evidence come from the latest server answer; the previous answer
stays visible while a refresh is failing. Card headings, messages, evidence and code use native browser selection and copy. Buttons remain the only checkpoint actions. See the [selection checks and rollout notes](../assistant/report-cards.md#native-selection-and-copy).

## Links

Household and Updates appear only when their app is registered in `Apps.byId`.
Neither has a fallback link to an uninstalled app. Project setup does not affect link visibility.

| Accessible name | Selector | Destination |
| --- | --- | --- |
| `Chat` | `a[data-home-link="chat"]` | Stock Coding home (`/?app=pi.coding.app`) |
| `Coding` | `a[data-home-link="coding"]` | Stock Coding app on `project.session` when configured (`?app=pi.coding.app`); Coding home if unconfigured |
| `Household` | `a[data-home-link="household"]` | `/?app=manolo.household.shopping` |
| `Updates` | `a[data-home-link="updates"]` | Registered `manolo.updates.*` app (prefers `manolo.updates.dashboard`) |

The Coding link is named **`Coding`** and its href is built with
`useLinks().href({ kind: "workspace", workspace: project.session }, { kind: "app", app: CodingApp })`.

## Stable selectors

| What | Selector |
| --- | --- |
| App root / latest status | `main[data-manolo-home][data-status]` |
| Status badge (accessible name is the status label) | `[data-home-status]` |
| Audience line | `[data-home-audience]` |
| Current Project card | `[data-home-project]` (`[data-project-name]`, `[data-machine]`, `[data-folder]`) |
| Task card, keyed by task | `[data-home-task][data-task-id="<taskId>"]` |
| Section heading | `[data-home-section]`: `Needs you`, `Working`, or `Finished` |
| Server or blocked message | `[data-home-message]` (blocked uses `role="alert"`) |
| Mutation failure | `[data-home-action-error]` (`role="alert"`) |
| Loading / unavailable setup state | `[data-home-setup]` when unconfigured |
| Offer action / expiry | `[data-offer-action]`, `[data-offer-expiry]`, `[data-offer-expired]` |
| Checkpoint / receipt | `[data-checkpoint]`, `[data-receipt]` |
| Evidence card | `[data-home-evidence]` |
| Evidence fields | `[data-evidence-task-id]`, `[data-evidence-verdict]`, `[data-evidence-commit]`, `[data-evidence-base]`, `[data-evidence-checks]`, `[data-evidence-draft]`, `[data-evidence-next-action]` |

## Actions and status mapping

- `waiting` → `Needs you`: buttons `Approve` and `Decline` send `answer` with the
  entire `offer` unchanged and `approve: true|false`; `Cancel` is also allowed.
  An expired or empty offer does not enable answers.
- `blocked` → `Needs you`: shows `message` as an alert and offers `Cancel` when
  `taskId` is present.
- `working` → `Working`: shows `message`, notes that work remains in Coding until
  handoff is verified, and offers `Cancel`.
- `ready` → `Finished`: shows the verified latest answer and offers only
  `Keep working` (`keep` with `project.revision` and `checkpoint`).
- `finished` / `cancelled` → `Finished`: shows the message and any receipt; no
  further action buttons.
- `unconfigured`: shows the setup hint and keeps the same installed-app links.

To wait for a running task in a browser trial, use
`[data-task-id="<taskId>"]`. Publish evidence to
`/manolo-home/evidence/<taskId>.json`, then wait up to one poll interval for
`[data-evidence-verdict]`, `[data-evidence-checks]`, and the other evidence
selectors on the same page. No evidence update triggers execution.
