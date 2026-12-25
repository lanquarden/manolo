# Session feedback

In a disposable [Manolo assistant](README.md) trial, open a **session** in Coding. As the owner, add **Manolo feedback** to the session’s Settings. Add it only to sessions whose participants can see your answers. The server refuses creation in a project or Global, even if Settings lists the kind there. Nothing is enabled by default. Remove the thing to opt out and retire its inbox.

The main agent can use these code-mode tools when the session holds the thing with the ask grant:

```js
return await tools.manolo__assistant__feedback__ask({
  question: 'Which draft should we discuss?', choices: ['Short', 'Detailed']
})
```

This returns `{ id }`. The signed-in owner who added the thing can see the pending card under **Today**, jump to the session, reply or dismiss. **A reply records a preference, not permission to act.** It does not send a prompt, wake a worker, modify a schedule or execute anything. On a later turn the agent can check the same request:

```js
return await tools.manolo__assistant__feedback__read({ id: 'id returned by ask' })
```

The result has `status` (`pending`, `answered`, `dismissed`) and `choice` (empty unless answered). Do not poll, send secrets, or use these choices as approvals. The question and result may appear in tool output or session history. Removing the thing does not erase transcripts.

## Preparing a handoff without another turn

Only the configured private coordinator can attach `handoff` to `ask`. Use a stable, opaque ASCII request key (1–100 letters, digits or `._:-`, not the user’s message) for the work, including any clarifications. Each choice maps to an ordered array of fully specified proposals, one per intended task. For example, with synthetic IDs:

```js
const draft = {title: 'Compare routes', brief: 'Compare direct routes only', project: '',
  provider: 'fixture', model: 'synthetic-astra', when: 0, repeat: 'once'}
return await tools.manolo__assistant__feedback__ask({
  question: 'Which model?', choices: ['Astra', 'Not sure'],
  handoff: {requestId: 'trip-42', batches: [[draft], []]}
})
```

Astra prepares one **Awaiting handoff review** card on Today. Do not separately call `propose`. Use an empty batch if anything is unresolved. **Other — write my own answer** records one line up to 400 characters (`source: owner-custom` in `read`); only an exact listed answer after trimming can select a batch. No fuzzy matching or interpreting prose as instructions. Otherwise Today asks for clarification; **Continue with Manolo** focuses the composer without sending. The agent can read the original choice on a later turn. An ordinary or pre-upgrade question has no draft mapping and cannot safely be backfilled. Task-session feedback stays a preference; use steering to continue that task.

The native inbox holds the card, mapping, decision and latest outcome. The response handler prepares reviews immediately. A signed-in receipt read retries unfinished preparation after interruption. Check board capacity (12 total), private placement and coordinator grant, then reload Today. Pending preparation blocks replacement. SQLite stores request/card and ordered proposal IDs even after decline or consumption. This is a historical receipt, not a live pending count. No model turn, dispatch, scheduling or approval occurs. Check each project, brief and model separately; **Approve & Build** dispatches. See [source trace, authorization and amendment design](feedback-lifecycle.md).

## Limits and checks

- One pending card per session. Plain one-line text, up to 400 characters and 2–5 distinct choices of up to 64 characters. The server generates an ID; the owner chooses an index in that exact card, writes a custom answer or dismisses it. Updates are serialized in the thing value. A stale ID or second response is refused. A new question replaces the previous completed card; there’s no history API.
- Roam 1.11.0 supplies the maker identity, session workspace kind, authenticated caller, grants and native per-thing persistence. Creation requires a person with Admin and the owner flag. Reading the question and recording a response additionally require a sign-in and the original owner. The UI follows a change counter, not a public feed of questions. Moving the thing cannot transfer the binding to another session. Worker calls check the original session even if another worker has a grant. The tool has no planner or execution API. This is not a sandbox for other tools on the same machine.
- `mise exec -- node --test assistant/requests.spec.mjs` exercises the plugin worker, grants, RPCs and persisted value on stock `kindServer` with disposable storage and a minimal session workspace registration. It does not run a model, a complete agent session, a browser or a live deployment.

## Upgrade compatibility

Use 0.9.1 or later for existing inboxes. 0.9.0 incorrectly reused storage version 1 and can fail to reload on an existing home. Version 2 validates and retains the old owner, session, generation, card and decision. It does not replay a response. After migration, do not downgrade to v1 code over the newer data; use a compatible forward fix or restore a matching backup. `assistant/feedback-upgrade.spec.mjs` applies the current plugin over the pre-link release in a disposable Roam process with a pending question. It requires the Git history containing `e25bbfd` (as in CI).
