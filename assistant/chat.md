# Direct chat in Manolo

Chat is a compact view of a selected Coding session, not a second conversation or a different assistant. Choose **Show chat** to read the main conversation. The history starts collapsed so it does not displace the dashboard on a phone; it opens when a new run or answer is observed. You can compose while the history is closed. **Open in Coding** opens that same session with its full controls. If no model is configured for the session, use the native model picker or check the session in Coding.

## What the composer sends

- It sends only what you submit, using the stock Pi Roam composer. Drafts are keyed to the conversation and follow Pi Roam's ordinary per-person, per-device draft handling. This plugin adds no retry queue and does not replay a prompt after navigation or a reconnect. If the connection dropped mid-send, inspect the transcript before sending again.
- **Page context** previews the dashboard context before you share it. **Add context to draft** inserts the displayed text into the editable draft, without sending. You can remove or edit it. If you send it, it is visible to the agent and goes into the session transcript like any other message. This is not a hidden prompt field, a grant, or an instruction to act. Context can remain in the draft when you change views; review it before sending.
- Native Send, Read and model configuration permissions still apply. Opening a chat can start its worker, just as opening it in Coding can. This is different from displaying session summaries in the Conversations directory, which does not hold workers.

## Plugin boundary

`Chat` mounts only for a session in the owner dashboard. It takes `session`, a Coding `href` generated with Roam's link helpers, and a short plain-text `context` selected by the app. Do not pass raw URLs, query strings, login details, private tool output, or text the person cannot share with the selected session. The component shows and inserts the same text (capped at 800 characters). Keep dashboard styles from matching stock composer and transcript controls inside `[data-manolo-chat]`.

The component uses only the Pi Roam 1.11.0 public APIs: `useMainConversation`, the `AgentConversation` holder, and `Transcript`, `TranscriptDock`, `AttachDrop`, `useMarkRead` and `SessionComposer`. It does not import Coding internals or make its own `submit` calls. Feedback and reminder choices do not send a chat message.
