# From preference to review, and from steering to authority

Scope: local Manolo at `e25bbfd` plus this patch, pinned stock Roam 1.11.0, public [Infinitary source](https://github.com/infinitary-labs/infinitary-apps/tree/6fdfc1cc6c8cdb2b5a0f36083b5189f0283cc499/src) at the [research pin](../docs/research/sources-2026-12-24.md), not the older fork. Paths below are relative to each repository. Only synthetic tests and public code; no production messages, provider traces, home databases, operator logs, GitHub state or other tasks inspected. No evidence that installed versions or model decisions match this checkout.

## Manolo: reproduce and fix

`assistant/dispatch.spec.mjs` uses a disposable private mailbox and signed-in RPCs. The same “Which model?” → Astra on an ordinary card gives `answered`, **zero** board entries. This reproduces the missing transition, not the original inference. Before this change `assistant/plugin/requests-server.ts` only updated the Roam thing value and `server.ts` mirrored generation/pending to `ledger.ts`. `requests-web.tsx` read a receipt; Continue focused chat. `worker.ts` exposed `read` for a later turn. Only a separate `coordinator__propose` reached `Board.propose`. Neither polling the board nor clearing a pending flag caused that tool call. A subsequent turn could make it, but was never guaranteed to.

```mermaid
sequenceDiagram
  participant C as Coordinator worker
  participant I as Native feedback inbox
  participant O as Signed-in owner / Today
  participant B as Board SQLite
  participant Q as Dispatch queue
  participant T as Task session
  C->>I: ask(question, choices, optional request + batches)
  I-->>O: generation invalidation, pending read
  O->>I: respond(card UUID, index or custom)
  I->>I: serialize owner check + decision
  alt resolved linked choice
    I->>B: prepare(request, card, ordered drafts)
    B->>B: atomic proposals + durable receipt
    B-->>I: original IDs even on retry
    B-->>O: Today board refresh
  else unresolved or unlinked
    I-->>O: preference receipt and clarification guidance
  end
  opt separate owner Approve & Build
    O->>Q: confirm edited brief, target and model
    Q->>Q: claim once and consume proposal
    Q->>T: private setup, bind, submit root input
    T-->>O: attributed reports in ledger
    O->>T: revision-checked steer, same root
  end
```

The [new contract](requests.md) avoids a second LLM turn. `requests.ts` and `proposal.ts` define optional typed branches; `worker.ts` and `routing.ts` teach their use even when existing local instructions persist. `requests-server.ts` requires the local worker and coordinator grant on ask; at resolution it checks original owner, mailbox, private parent/session and current local coordinator grant. `board.ts` uses `BEGIN IMMEDIATE` and a unique owner/session/request row in `manolo-tasks.sqlite`. Within a batch, position identifies a task. A different card reusing a resolved key cannot recreate it. No task text or answer in that deduplication table. Proposals themselves are private data. `tasks.tsx` refreshes every five seconds while visible; it requires manual selection when a suggested model is unavailable. Actual availability is rechecked on dispatch. The existing receipt, focus, conversation filters and scoped instructions UI are retained, not replaced.

The native inbox and SQLite cannot commit together. An answered linked card with no outcome blocks overwrite and is retried on authenticated receipt read, not by a daemon. SQLite rollback prevents partial batches. Reopening an inbox after commit before outcome write reuses IDs, even if proposals have since been consumed. Deleting the inbox before preparation can lose the continuation. A permanent failure needs intervention. One pending question per inbox; no attempt to match different request keys, arbitrary `propose` calls or paraphrases. The coordinator must supply the mapping; it is not proof of owner intent, model availability or the exact originating transcript message. Templates are not inferred from a label. Custom text is returned as owner preference data, not submitted as an owner chat turn.

## Infinitary: feedback and action are separate transitions

```mermaid
sequenceDiagram
  participant UI as Renderer
  participant H as Host card actions
  participant S as Cards / task capture
  participant F as Firstmate
  participant W as Crew task
  UI->>H: cards.act(action, mounted offer, collected answers)
  H->>H: validate current offer, action, required answers, effect
  H->>S: closing choice: resolve and record actor/answers
  alt coordinator decision
    H->>F: typed card-choice wake
  else crew decision
    H->>W: attributed steer or queue for eligible resume
  else host action
    H->>H: effect-specific checks and handling
  end
  opt separate allowed start
    F->>W: start or dispatch queued task through host
  end
```

Selected paths at the pin, not a claim that every click takes every step:

- `src/renderer/src/app/cardActions.ts:131,515,915` separates draft picks, action submission and thread replies. `src/core/orchestrator/cardActions.ts:302–446,683–789` checks stale offers, submitted values and specialized approvals before resolving applicable actions. `cardYeses.ts:24–62` distinguishes explicit `allows.action` and scope from validation and stopped-call gates. Not every answer is a yes.
- `src/core/orchestrator/cardService.ts` owns card lifecycle; `src/core/storage/cardStore.ts:272,373,494` stores offers, revisions and resolution (time, chosen action, answers and route). `src/core/orchestrator/cardResolutions.ts:116–152` records `card_resolved`, actor, answers and carried facts; syncs gates and may close answer tasks. Deferral is different.
- `src/core/orchestrator/cardActions.ts:1138–1169,1294–1326` routes typed choice wakes or steers and surfaces failed delivery. `crewSteer.ts:312,498–526,587,1234` distinguishes live, held, resumable and absent sessions. `hostOps.ts:1145` and `starts.ts:395,756,1185` separate dispatch from resolution. `answerDelivery.ts` judges typed action evidence for captain messages, not correctness or proof that every card wakes a model. No upstream runtime, IPC authentication audit, crash test or equivalence claim.

## What the model actually receives

- `gateway/server.mjs` selects a configured home by verified subject for HTTP and WebSockets; `runtime/home.mjs:40–63` obtains native owner sessions. A display name, administrator overview, shared view, quoted sender tag or forwarded header is not that principal. `assistant/plugin/orchestration-server.ts` uses `admitOwner` plus a signed-in person. `requests-server.ts` also checks the creating owner and session. The agent's session identity is not a person.
- `dispatch.ts:119–140,181–201` installs scoped Prompt instructions, Feedback and either Coordinator or TaskReports. `orchestration-server.ts` passes the **reviewed**, possibly edited brief to `AgentConversation.submit` under the owner's call context. Roam `plugins/sessions/agent-conversation.ts:125,224` stamps the person; `plugins/harness/contract.ts:297` and `plugins/harness/own.ts` render the escaped sender block before text. A coordinator-generated draft submitted by the owner therefore looks like owner input, **not** a separately identified coordinator constraint. The sender block identifies a person, not their installation-owner flag, OAuth subject or scope of approval. Other session agents, subagents, sibling conversations and plugin inputs have distinct author kinds. Prompt text is guidance, not an access check.
- `assistant/plugin/queue.ts` claims dispatch; `ledger.ts` stores brief, run facts and review state. Neither dispatch receipt nor `review=open/closed` is a downstream publication grant. `orchestration-server.ts` checks open/sent/session/revision for steering and sends text to the same root with `whenBusy=steer`; no new brief version, permission object or instruction replacement. `instructions.tsx` edits local instructions for future prompts, not inherited policy or tool grants.
- `reports-worker.ts`, `reports-server.ts`, `supervision-server.ts` and `ledger.ts` bind worker, task session and owner. Details stay in the owner ledger; `coordinator__status` can return summaries as untrusted tool data. `worker.ts` adds counts, not report prose, to the coordinator prompt. Only a separately armed [background update](background.md) can turn a qualifying new blocked/completed report into a one-shot plugin input. `background.ts:103–115` sends ID and kind, not an owner message, and says not to delegate.

**Publication brief:** plausible mismatch, not a verified incident diagnosis. A publication goal may coexist with a carried “ask before publishing” constraint, task instructions limiting work to the submitted brief, a project rule or absent downstream permission. No typed amendment or action-specific approval is delivered by steering. Conversely, if the final submitted brief already unambiguously authorized that exact operation and policy allowed it, another question might have been unnecessary. There is no evidence here of the final wording, effective prompt, tool availability, report freshness or reason for the model's decision. No PR was inspected or published.

**Cross-project follow-up:** `taskInstructions` forbids starting tasks or messaging elsewhere. A report can inform Manolo but cannot request orchestration. Even a working background notice is status-only. Design a separate `suggestFollowUp` record, bound server-side to owner, source run/session, revision and retry key. Accept only from its private open task; do not relay transcripts or treat claimed owner words as authorization. Surface a labelled suggestion to that owner; allow editing the target, sanitized brief and model before converting once to a normal review. No worker-to-worker authority, automatic cross-project data transfer, publication or inherited approvals. This is design only.

## Versioned owner amendments — design, not enabled

| Source / state | Effective precedence | Can authorize effects? |
|---|---|---|
| Platform policy, enforced project/organization restrictions, grants | Hard ceiling; refuse conflicts even for owner | Necessary, not sufficient |
| Latest authenticated owner amendment for this task | Supersedes named coordinator constraints and explicitly replaced prior owner fields; preserve everything else | Only through separate exact action confirmation |
| Original owner-confirmed brief / earlier amendments | Baseline until explicitly superseded | Only matching unspent approval |
| Coordinator suggestions and defaults | Fill gaps only; retain provenance | No |
| Ordinary steer, preference, report, agent/plugin message, quoted content | Guidance or evidence; ambiguity requires clarification | No |
| Revoked, expired, changed, spent or uncertain approval | Deny; reconcile uncertain effects before another attempt | No |

Implementation order:

1. Extend `ledger.ts` with immutable brief versions and provenance per field. Snapshot v1 at dispatch; mark legacy mixed-origin text unknown rather than guessing. Owner-only **Amend task** in `task-board.tsx` shows effective diff and policies. In `orchestration-server.ts` compare owner, run, bound session, open/sent state, expected version and revision. Atomically append actor, timestamp, request key, replacement fields, reason and superseded IDs. Identical retries return the original result, changed payload conflicts.
2. Separate fixed policy from mutable assignment. Render the current version and superseded constraints as labelled task context on each turn; never concatenate arbitrary feedback into system policy. Persist a delivery record with the version. Use the same `ROOT_MAIN`, a versioned request ID, and owner-context `steer` if busy or normal submission if idle. Background notifications must be plugin-authored. Track acknowledged versus uncertain; after a crash reconcile against the transcript, never blindly replay. Fence old turns at effect time.
3. Gate effects outside the model. Bind approval to owner, task/session, version, action, target repository, branch/base, exact head and payload digest, expiry and nonce. Recheck policy and atomically consume at the executor. Invalidate on drift, edit, closure or revocation; an uncertain publish requires reconciliation. Without a trusted enforcement path, do not claim prompts control arbitrary shell access.
4. Extend `assistant/dispatch.spec.mjs` (already tests same-session steering, stale revision and duplicate request ID) and ledger/queue tests: race two amendments, reject foreign person/worker/plugin and forged sender text, preserve prior history through restart/compaction, verify busy/idle delivery exactly once, reject stale in-flight effects, deny scope drift and revoked/expired/replayed approvals, and verify follow-up suggestions cannot dispatch. Use a fake publisher and assert zero external writes.
