# One prompt in Manolo

The field below the portrait is the starting point. Press Enter to submit or Shift+Enter for another line. No selector is required. The field appears only on **Today**. From other tabs, choose **Ask Manolo on Today** to return to your main draft, or **Review handoffs on Today** to jump to pending proposals. Task steering opens Today with a separate, labeled destination. Review cards appear on Today. Drafts in the field and unsaved local edits live only in this page, not in browser storage.

| Try | What happens |
| --- | --- |
| Remind me tomorrow at 9 to call Sam | Preview a reminder at 09:00 in the browser's timezone. Edit details or save it. |
| Remind me to check the oven in 15 minutes | Preview a relative deadline. |
| Decision: Where should we go? \| Lisbon \| Ghent | Preview a personal decision card with selectable answers after saving. |
| Research train routes to Ghent | Review a brief, destination project, timing and model. Only **Run now** dispatches. |
| Show my reports | Read the latest structured report for each of the newest 50 task records. Use Tasks for older records. |
| How did we get here? | Send to the private coordinator. **Show chat** opens the same history as Coding. |

Explicit requests like the examples are parsed locally without a model. `Task:` and `Reminder:` are shortcuts for a task brief or immediate reminder. Local previews aren't submitted to the coordinator. Other wording, including ambiguous dates, is sent as written to the main conversation. For the first chat submission Manolo creates the private project and session and keeps the text for you to send after checking the model. Ordinary chat uses the current model and can cost money. The coordinator can propose a [task](dispatch.md), draft a reminder, or ask for [feedback](requests.md). It can't read the planner or approve proposals through these tools. Reminder drafts persist separately from scheduled reminders, up to 12 per owner. Acceptance consumes a draft and saves the owner's version in one transaction.

**Steer** on a task or report gives the field a visible destination. **Send guidance** submits to that existing task session with native steer semantics. It can start a paid turn if idle. The server checks the owner, run revision, open status and private session. Cancel to return to the main draft. An answer to a feedback or decision card is not a steer or authorization.

The prompt uses Roam's public `AgentConversation`, `ModelPicker` and `Transcript` APIs. Opening the dashboard with a configured main conversation can start its worker; it does not submit a message on mount or replay after a disconnect. If delivery is uncertain, check the original session in Coding. Use Coding for attachments, commands, stopping work and full transcript controls.
