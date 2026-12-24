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

## Why a model choice may leave Tasks empty

The owner reply updates the session inbox and clears the pending signal in supervision. Today reads the latest answered question back as **Preference received**, including after reload until replaced. Dismissal leaves no receipt. Choosing a model this way does not configure it. There is no automatic link between a question and a proposal.

For a coordinator question, **Continue with Manolo** focuses the main draft without sending. Ask it to read the choice and propose a handoff. For another session follow its Coding link or steer the existing task. The coordinator’s separate `propose` call creates **Awaiting handoff review** on Today, not a run. Review the brief, project and model. Only **Run now** dispatches; **Running** indicates observed activity, not merely a submitted brief. A later idle status is not proof of completion.

## Limits and checks

- One pending card per session. Plain one-line text, up to 400 characters and 2–5 distinct choices of up to 64 characters. The server generates an ID; the owner chooses an index in that exact card or dismisses it. Updates are serialized in the thing value. A stale ID or second response is refused. A new question replaces the previous completed card; there’s no history API.
- Roam 1.11.0 supplies the maker identity, session workspace kind, authenticated caller, grants and native per-thing persistence. Creation requires a person with Admin and the owner flag. Reading the question and recording a response additionally require a sign-in and the original owner. The UI follows a change counter, not a public feed of questions. Moving the thing cannot transfer the binding to another session. Worker calls check the original session even if another worker has a grant. The tool has no planner, network or execution API. This is not a sandbox for other tools on the same machine.
- `node_modules/.bin/node --test assistant/requests.spec.mjs` exercises the plugin worker, grants, RPCs and persisted value on stock `kindServer` with disposable storage and a minimal session workspace registration. It does not run a model, a complete agent session, a browser or a live deployment.
