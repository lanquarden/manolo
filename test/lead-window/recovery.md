# Lead recovery projection — offline contract

[Projection](../../assistant/kurowire/managed/lead-window.ts) · [focused tests](recovery.test.mjs) · [existing conservative mode](../../docs/lead-window.md)

```sh
mise exec -- node --test test/lead-window/{projection,recovery}.test.mjs test/lead-context-contract.test.mjs
```

The trusted host calls `recoveryMarks(view, first, previous, evidence, current)` and passes the opaque result as `marks.recovery` to `projectWindow`. This is a local capability for one preparation, not a credential or a wire format. `current()` must synchronously return exactly `{session, conversationId, revision}` using the current trusted host binding. Session and revision are nonempty strings, conversation is a positive Durable numeric ID. Never derive them from request text. The host must compare the evidence session with the actual worker and fence every evidence or permission change with a non-reused revision. Call `assertRecoveryCurrent(key)` immediately before cursor commit and again synchronously inside the final dispatch fence. Stale evidence, a changed view or prior cursor, a substituted handle, and an observed revision change even if restored invalidate the attempt. The host must separately bind the projected payload, stream and cursor transaction. Neither the projection nor a thrown hook alone prevents transport.

`RecoveryEvidence` contains the same scope and four cumulative arrays of exact native IDs:

- `completed`: trusted closed run starts, including terminally rejected runs. Do not mark an interval closed if a missed boundary could conceal unfinished work. A gap prevents cutting past that run. Completion never releases an instruction.
- `superseded`: individual inputs explicitly superseded by the owner. Never guess from age, an assistant answer, a task ending or a later user message. A superseded input becomes eligible for ordinary prefix removal, not immediate deletion.
- `settled`: assistant entry IDs with **all** assignment calls independently resolved. Any unresolved assignment retains its entire interval and paired results. Late returns, steers and question answers stay pinned as inputs until separately disposed. Missing or unmatched tool results fail closed.
- `refused`: append-only in receipt order, exact inputs definitively rejected by the host **without any dispatch**. Only never-admitted work, never an existing constraint or a delivered return. Filter those inputs even below the trigger to avoid replay. The cursor retains a count and digest to reject lost or substituted receipts. A projection overflow, hook exception, uncertain provider outcome or generic unanswered submission is not proof of refusal. The host must keep rejected work visible and retrievable; no hidden resubmit.

Without evidence the original conservative path remains. After opting in, missing recovery authority fails closed. Native messages are never modified or copied to another history. The tests use stock Durable 1.12 in-memory storage and context derivation with invented entries; they prove original retrieval and enumeration, not browser search permissions. The private stock derivation import is test-only. A 1,000-unit estimate reproduces overflow at mandatory input 13. A short next turn still fails absent a receipt, but fits with a receipt while retaining the twelve preceding constraints. A separate 64-turn synthetic sequence uses explicit supersession.

Usable input is exactly `contextWindow - maxTokens`. At `>= floor(usable / 2)` cut the shortest closed prefix reaching `<= floor(usable / 10)`, or as far as safely possible. System, active inputs, unresolved rounds and the current run can exceed the low target. Never dispatch over usable. Weights estimate UTF-8 JSON bytes divided by four and rounded up, not tokenizer or final wire size. Full-view validation and digesting still cost time and memory proportional to history; only the projected working set and refusal cursor are bounded, not active obligations or host evidence.

No production source for trustworthy supersession, complete assignment settlement, per-input no-dispatch receipts, anti-rollback or a distributed dispatch fence is supplied here. Without those sources keep the affected pins, or refuse when mandatory content cannot fit. This does not enable rolling, alter provider settings or authorize work.
