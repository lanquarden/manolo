# One prompt in Manolo

The field below the portrait is the starting point. Press Enter to submit or Shift+Enter for another line. No selector is required. The field appears only on **Today**. From other tabs, choose **Ask Manolo on Today** to return to your main draft, or **Review handoffs on Today** to jump to pending proposals. Task steering opens Today with a separate, labeled destination. Review cards appear on Today. Drafts in the field and unsaved local edits live only in this page, not in browser storage.

| Try | What happens |
| --- | --- |
| Remind me tomorrow at 9 to call Sam | Preview a reminder at 09:00 in the browser's timezone. Edit details or save it. |
| Remind me to check the oven in 15 minutes | Preview a relative deadline. |
| Decision: Where should we go? \| Lisbon \| Ghent | Preview a personal decision card with selectable answers after saving. |
| Research train routes to Ghent | Review a brief, destination project, timing and model. Only **Approve & Build** dispatches. |
| Show my reports | Read the latest structured report for each of the newest 50 task records. Use Tasks for older records. |
| How did we get here? | Send to the private coordinator. **Show chat** opens the same history as Coding. |

Explicit requests like the examples are parsed locally without a model. `Task:` and `Reminder:` are shortcuts for a task brief or immediate reminder. Local previews aren't submitted to the coordinator. Other wording, including ambiguous dates, is sent as written to the main conversation. For the first chat submission Manolo creates the private project and session and submits that text once when setup succeeds and a model is available. If delivery is uncertain, inspect Coding before sending again. Ordinary chat uses the current model and can cost money. The coordinator can propose a [task](dispatch.md), draft a reminder, or ask for [feedback](requests.md). It can't read the planner or approve proposals through these tools. Reminder drafts persist separately from scheduled reminders, up to 12 per owner. Acceptance consumes a draft and saves the owner's version in one transaction.

**Steer** on a task or report gives the field a visible destination. **Send guidance** submits to that existing task session with native steer semantics. It can start a paid turn if idle. The server checks the owner, run revision, open status and private session. Cancel to return to the main draft. An answer to a feedback or decision card is not a steer or authorization.

The prompt uses Roam's public `AgentConversation`, `ModelPicker` and `Transcript` APIs. Opening the dashboard with a configured main conversation can start its worker; it does not submit a message on mount or replay after a disconnect. If delivery is uncertain, check the original session in Coding. Use Coding for other file attachments, commands, stopping work and full transcript controls.

## Paste screenshots and images

Focus the Today message field and paste with **Ctrl+V**, **Cmd+V**, or your browser's Paste command. Paste up to **four PNG, JPEG or WebP images**, at most **8 MiB each**. Each has a thumbnail and an individual Remove button. Paste or type text as usual, or send only images. Without a steering destination, images go to private coordinator chat, bypassing local task, reminder and report shortcuts.

For an existing open task, choose **Tasks → Steer task**, verify **Steer · title**, paste and press **Send guidance**. Images use that task’s root conversation and model, not the coordinator’s. Change the task model in Coding if necessary. A changed revision, private destination or model can block submission; inspect the task before retrying. Cancel discards the steering draft and restores the coordinator draft. Inspect delivered guidance in the task’s Coding transcript. Neither text nor images replace the recorded initial brief or grant new authority.

On first image use, send once to set up the private conversation. Manolo looks for a vision model within the configured provider. Send the retained draft when ready. Manolo checks the selected model before uploading and again before submitting. If the model is text-only or its capabilities can't be confirmed, the draft stays put. If an upload fails, no chat message is submitted; retry manually without repasting. If delivery itself is unconfirmed, check Coding before retrying. Do not switch to a text-only model in another tab while an image turn is queued: Roam's native queue uses the conversation's model when it runs.

Unsent text and thumbnails stay in the open page, including across Today tabs, but not after a full reload. Once you press Send, successful uploads are files in the conversation's native uploads folder, even if a later upload or the message fails. Coordinator images are accessible from the attachment chips in **Show chat** or Coding; activate a chip to view the picture. The selected provider receives the image content for inference. Manolo does not log the image contents or add a new public upload route.

### Rollout and verification

Run `mise exec -- node --test assistant/clipboard.browser.mjs` with working Chromium. This uses a disposable stock Roam home and a loopback OpenAI-compatible fixture: it checks native keyboard and browser paste, a refused upload and an interrupted submission with draft recovery, matching image bytes at the selected model endpoint, and picture rendering after reload in the owner-only conversation. It also cancels a task draft, steers with a different image, checks the task provider payload and expanded mention, and verifies that coordinator history did not change. The Today portrait check waits for Orbit to paint each motion mode before comparing frames. A delayed first paint cannot stand in for resumed animation. It does not call a live provider.

`manolo.assistant` 0.12.0 was the clipboard rollout, not a version to republish. For a new [signed capability release](../docs/capabilities.md), bump the [current plugin version](plugin/plugin.json) when changing its contents, retaining the existing `assistant` grant and stock Roam 1.11.0. For an already managed assistant no new grant, storage migration, chart change or secret is required. Check for duplicate local sources first. Reload open tabs after updating: orchestration and clipboard RPCs are now version 2. After approval, canary with a non-sensitive test image in a disposable, authorized home. Check that the selected provider accepts image input, that the image can be opened in Today and Coding under the same signed-in owner, and that a text-only choice retains the draft. Promote the exact tested digest, or roll back to the previous permitted release. Rollback does not remove any already-uploaded files.

## Retrying a direct Today handoff

`coordinator__propose` requires a `proposalId` alongside the draft. Pick a fresh opaque key per intended handoff (1–100 ASCII letters, digits or `._:-`, not the brief). If a response is lost, reuse that key and the same fields. A changed draft under the same key is rejected. Different keys can intentionally create identical cards. For [feedback-linked batches](requests.md), use only the batch request ID, not a separate direct call.

The owner’s SQLite receipt stores the key, draft fingerprint and original card ID atomically with the card. A retry returns that ID even after restart, decline, scheduling or dispatch; it never reopens a card or starts work. Check coordinator status for pending cards. A full board still allows receipt lookup; a failed insertion reserves no key. Older cards have no key, so check Today before resubmitting pre-upgrade work.
