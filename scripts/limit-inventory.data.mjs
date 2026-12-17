// Classification, explicit lists, baseline fingerprints and the two layer investigations for the named-limit inventory.
// `scripts/limit-inventory.mjs` reads this file; `test/limit-inventory.test.mjs` makes the default `node --test` fail when
// it and `src/**/*.mjs` disagree.
//
// This file holds no numeric values. `CLASSIFIED` describes a bound (class, owner, rationale, way out); `LEGACY_BASELINE`
// records the initializer expression each untouched legacy bound was accepted at, so a silent edit to one is a failure.
// Every value is read from the source on each run.
//
// `LEGACY_BASELINE` exists so untouched legacy constants do not block unrelated work; it is not a place to put a new
// limit. Adding a limit to `src` fails until it is classified, a classified key that disappears is stale and fails, and a
// baseline key that disappears is a warning because pruning it changes no behaviour.

export const CLASSIFIED = {
  'src/infinitary-axi.mjs::LIMIT': {
    class: 'physical-resource', kind: 'query-page-size', owner: 'Infinitary AXI reconciliation',
    rationale: 'Request and validate one newest-30 page of native AXI rounds to bound the search for the full marked input. This is measured in stock rounds, not owner history receipts, and a missing match is not proof that no send occurred.',
    wayOut: 'Leave unmatched evidence pending until the receipt expires; never resubmit on a miss. Review both the query and response validation together; test/infinitary-axi.test.mjs checks the requested page size and rejects a 31-round response.',
  },
  'src/infinitary-axi.mjs::INPUT_LIMIT': {
    class: 'physical-resource', kind: 'projection-budget', owner: 'Relay turn input projection and Infinitary AXI adapter',
    rationale: 'Bound trimmed input before the private marker in UTF-16 code units, matching the relay turn input projection. The adapter checks both send and reconciliation inputs and never clips the text used to establish identity.',
    wayOut: 'Shorten new input before admission; keep the exact original input for an existing receipt. Coordinate changes with relay, worker and turn-store validation; test/infinitary-axi.test.mjs rejects a 4,001-unit input without launching a command.',
  },
  'src/infinitary-axi.mjs::REPLY_LIMIT': {
    class: 'physical-resource', kind: 'projection-budget', owner: 'Relay completed-turn projection and Infinitary AXI adapter',
    rationale: 'Bound the completed native reply line and any closing words in UTF-16 code units so the relay can return the exact done text and history reply. This is not the live stream budget, even though the values match.',
    wayOut: 'Fail an oversized reply rather than clipping it or substituting the shorter line for oversized words. Coordinate changes with turn-store validation and relay done projections; test/infinitary-axi.test.mjs checks both fields at and over the bound.',
  },
  'src/infinitary-worker.mjs::MAX_HISTORY_BYTES': {
    class: 'physical-resource', kind: 'transport-budget', owner: 'Infinitary worker history response and relay history reader',
    rationale: 'Keep the serialized owner-scoped /v1/conversations JSON envelope strictly below the relay reader’s 2 MiB limit, measured in UTF-8 bytes. This is a response-size bound, not a receipt count or an AXI read window.',
    wayOut: 'Return unavailable instead of truncating receipts or returning a partial list. Coordinate changes with the relay reader; test/infinitary-worker.test.mjs covers scoped history through the worker and relay, not the byte cutoff.',
  },
  'src/board-dispatch.mjs::MAX_JOINED_ROOTS': {
    class: 'physical-resource', kind: 'concurrency-admission', owner: 'Worker joined Board dispatcher',
    rationale: 'Bound the scheduler scan, independent reconciliation timers and concurrent remote proof reads per worker. A configured root is not a slot or an approval.',
    wayOut: 'Drain completed assignments and remove their grants before provisioning more. A larger bound requires measuring reconciliation load against the lease horizon.',
  },
  'src/board-transport.mjs::MAX_BYTES': {
    class: 'physical-resource', kind: 'response-budget', owner: 'Worker Board dispatch',
    rationale: 'Bound each decompressed identity, task and receipt response before parsing it in a worker.',
    wayOut: 'Read only one root and a bounded event page. Keep oversized proof unavailable, never truncate and trust it.',
  },
  'src/board-reader.mjs::MAX_BYTES': {
    class: 'physical-resource', kind: 'response-budget', owner: 'Relay shared Board inspection',
    rationale: 'Cap decompressed bytes per Board response before parsing upstream messages on behalf of a reader.',
    wayOut: 'Narrow the task list by Blueprint. Treat an oversized thread as unavailable, not partially authorized.',
  },
  'src/prompt-evidence.mjs::PROMPT_EVIDENCE_BOUNDS.records': {
    class: 'physical-resource', kind: 'retention-budget', owner: 'Worker prompt evidence',
    rationale: 'Keep the most recent distinct compositions per conversation without unbounded document growth.',
    wayOut: 'Treat evicted evidence as unavailable; adjust the retention policy with a storage test.',
  },
  'src/prompt-evidence.mjs::PROMPT_EVIDENCE_BOUNDS.links': {
    class: 'physical-resource', kind: 'retention-budget', owner: 'Worker prompt evidence',
    rationale: 'Bound the generation references stored when one composition is reused.',
    wayOut: 'Use retained generation records; never infer that a missing link means no request ran.',
  },
  'src/prompt-evidence.mjs::PROMPT_EVIDENCE_BOUNDS.tools': {
    class: 'physical-resource', kind: 'retention-budget', owner: 'Worker prompt evidence',
    rationale: 'Bound per-tool digests, independently of the full tool declaration fingerprint.',
    wayOut: 'Compare the complete declaration hash and count when the per-tool list is truncated.',
  },
  'src/prompt-evidence.mjs::PROMPT_EVIDENCE_BOUNDS.sections': {
    class: 'physical-resource', kind: 'retention-budget', owner: 'Worker prompt evidence',
    rationale: 'Bound the attribution detail independently of the composed prompt.',
    wayOut: 'Use the entire prompt digest for equality, not just the retained section hashes.',
  },
  'src/prompt-evidence.mjs::PROMPT_EVIDENCE_BOUNDS.inputs': {
    class: 'physical-resource', kind: 'retention-budget', owner: 'Worker prompt evidence',
    rationale: 'Cap the submission references attached to one generation.',
    wayOut: 'Consult authorized durable run evidence for the full input list.',
  },
  'src/prompt-evidence.mjs::PROMPT_EVIDENCE_BOUNDS.attempts': {
    class: 'physical-resource', kind: 'retention-budget', owner: 'Worker prompt evidence',
    rationale: 'Bound the transport facts kept for one generation, above Pi\'s own four-attempt retry budget.',
    wayOut: 'Read an attempt past the bound as unmeasured; never infer that a missing fact means no dispatch.',
  },
  'src/prompt-evidence-view.mjs::PROMPT_EVIDENCE_VIEW_LIMITS.provider': {
    class: 'external-fact', kind: 'display-budget', owner: 'Worker prompt evidence view',
    rationale: 'Bound a provider name copied from the model catalog into the owner-facing evidence document.',
    wayOut: 'The pin is display metadata; read the full provider from the catalog, never from this projection.',
  },
  'src/prompt-evidence-view.mjs::PROMPT_EVIDENCE_VIEW_LIMITS.modelId': {
    class: 'external-fact', kind: 'display-budget', owner: 'Worker prompt evidence view',
    rationale: 'Bound a catalog model id copied into the owner-facing evidence document.',
    wayOut: 'The pin is display metadata; read the full model id from the catalog, never from this projection.',
  },
  'src/prompt-evidence-view.mjs::PROMPT_EVIDENCE_VIEW_LIMITS.api': {
    class: 'external-fact', kind: 'display-budget', owner: 'Worker prompt evidence view',
    rationale: 'Bound the transport API name a pinned model resolved to; it is the catalog\'s own vocabulary.',
    wayOut: 'Drop the field; the provider/model pair is the pin\'s identity and the API is attribution.',
  },
  'src/prompt-evidence-view.mjs::PROMPT_EVIDENCE_VIEW_LIMITS.thinking': {
    class: 'external-fact', kind: 'display-budget', owner: 'Worker prompt evidence view',
    rationale: 'Bound the reasoning level label carried with a pin; the levels are the model catalog\'s own names.',
    wayOut: 'Drop the field; the level is attribution and is never re-parsed from this projection.',
  },
  'src/prompt-evidence-view.mjs::PROMPT_EVIDENCE_VIEW_LIMITS.evaluationModel': {
    class: 'external-fact', kind: 'display-budget', owner: 'Worker prompt evidence view',
    rationale: 'Bound the evaluated model label projected for a matched behavioral evaluation, matching the UI display limit.',
    wayOut: 'Read the full model pin from the request pin or the behavioral evaluation report; never raise to embed prose.',
  },
  'src/prompt-evidence-view.mjs::PROMPT_EVIDENCE_VIEW_LIMITS.evaluationBaseline': {
    class: 'discretionary', kind: 'display-budget', owner: 'Worker prompt evidence view',
    rationale: 'Bound the reviewed baseline label carried on a matched evaluation summary, matching the UI display limit.',
    wayOut: 'Use a short baseline reference or schema label; full reviewed notes stay in the baseline fixture.',
  },
  'src/prompt-evidence-view.mjs::PROMPT_EVIDENCE_VIEW_LIMITS.evaluationDetail': {
    class: 'discretionary', kind: 'display-budget', owner: 'Worker prompt evidence view',
    rationale: 'Bound the redacted count-based status note projected on a matched evaluation reading, matching the UI display limit.',
    wayOut: 'Keep the detail to measured pass/fail/unmeasured counts; detailed per-scenario reports stay outside the wire view.',
  },
  'src/prompt-evidence-view.mjs::PROMPT_EVIDENCE_VIEW_LIMITS.bytes': {
    class: 'physical-resource', kind: 'transport-budget', owner: 'Worker prompt evidence view',
    rationale: 'Keep one execution detail answer small beside a maximal transcript under the relay\'s 1 MiB answer cap.',
    wayOut: 'Read the composition list on its own; never raise this to make one detail carry more evidence.',
  },
  'src/eval-evidence.mjs::MAX_EVAL_ENTRIES': {
    class: 'physical-resource', kind: 'retention-budget', owner: 'Evaluation evidence store',
    rationale: 'Bound the number of recorded behavioral and host-replay evaluation summaries retained per store file so reads stay constant-bounded.',
    wayOut: 'Deduplicate by composition and model; re-run evaluation after changing prompts or baselines rather than keeping unbounded history.',
  },
  'src/eval-evidence.mjs::MAX_EVAL_FILE_BYTES': {
    class: 'physical-resource', kind: 'parse-budget', owner: 'Evaluation evidence store',
    rationale: 'Cap the evaluation evidence JSON file read by the worker so a corrupted or oversized file fails closed immediately.',
    wayOut: 'Prune entries within MAX_EVAL_ENTRIES or point MANOLO_EVAL_EVIDENCE_PATH at a clean compact summary file.',
  },
  'src/task-store.mjs::CLAIM_CANDIDATE_BATCH': {
    class: 'physical-resource', kind: 'query-page-size', owner: 'Worker Task ledger',
    rationale: 'Bound each page of claim candidates in memory while scanning past full profile buckets.',
    wayOut: 'Continue to the next page; tune the batch with a test that places eligible work beyond a full page.',
  },
  'src/refusals.mjs::MAX_ERROR': {
    class: 'physical-resource', kind: 'model-input-budget', owner: 'Worker tool refusals',
    rationale: 'Bound the explanation supplied to the model for a refusal or one fault.',
    wayOut: 'Keep the explanation short and put recovery options in typed actions.',
  },
  'src/refusals.mjs::MAX_FACT': {
    class: 'physical-resource', kind: 'model-input-budget', owner: 'Worker tool refusals',
    rationale: 'Bound each string measure carried by a refusal.',
    wayOut: 'Supply safe counts or a compact redacted description instead of input text.',
  },
  'src/refusals.mjs::MAX_ITEMS': {
    class: 'physical-resource', kind: 'model-input-budget', owner: 'Worker tool refusals',
    rationale: 'Limit the number of values inside an observed fact.',
    wayOut: 'Use a count or a smaller representative set of authorized values.',
  },
  'src/refusals.mjs::MAX_REFUSAL_FACTS': {
    class: 'physical-resource', kind: 'projection-budget', owner: 'Worker Task transcript (a retained refusal)',
    rationale: 'One refused call\'s facts are read back into the Task detail beside every other tool call of the turn, so the projection is bounded as JSON rather than by how large a hand-edited or other-build record happens to be.',
    wayOut: 'A contract that does not fit is not published in pieces: the row keeps the failed-call text, and a tool that needs more room has to say less. The bound is not a transport cap - the relay and the worker apply their own independent lengths to every field.',
  },
  'src/refusals.mjs::MAX_REFUSAL_SOURCE': {
    class: 'physical-resource', kind: 'parse-budget', owner: 'Worker Task transcript (a retained refusal)',
    rationale: 'The longest text this module will parse as a contract at all, so an over-long legacy or foreign record is skipped instead of being searched for one.',
    wayOut: 'Keep the contract small enough to be one line of Pi\'s diagnostics block; a longer record is read as no refusal at all, never as a partial one.',
  },
  'src/task-tools.mjs::MAX_TITLE': {
    class: 'physical-resource',
    kind: 'display-cap',
    owner: 'Task tools (create_task titles and Inbox item titles)',
    rationale: 'One reader-facing line: a Task title in a list row or notification, and an Inbox item title, which is the whole visible item because its Markdown body is a read of its own. The ledger refuses a longer Inbox title and cuts a longer Task title; the relay projects a row title at the same view bound.',
    wayOut: 'Shorten the title and put the assignment in `task` or the detail in the Inbox body (MAX_INBOX_BODY_BYTES of Markdown). An over-long post_inbox title is refused with this bound rather than truncated, so the writer knows to move the detail.',
  },
  'src/task-tools.mjs::MAX_TASK': {
    class: 'physical-resource',
    kind: 'model-input-budget',
    owner: 'Task tools (create_task assignment and owner answers)',
    rationale: 'The assignment text is stored in the ledger, replayed into the execution prompt and rendered in Task detail, and an owner answer travels through the same input field. It keeps one Task a bounded assignment rather than a transcript.',
    wayOut: 'Split the obligation into a plan or child Tasks, and attach detail as workspace files. The relay refuses an owner answer longer than its view input bound, so a long answer must be shortened or filed as a report body.',
  },
  'src/task-tools.mjs::MAX_NOTE': {
    class: 'physical-resource',
    kind: 'one-line-display-budget',
    owner: 'Task tools (report_progress notes, block reasons, failure reasons, steer notes)',
    rationale: 'One line of progress, block or failure text, stored once and read in Task detail, the list row and steering. The ledger applies the same view bound to the same rows before writing them. It deliberately does not bound an Inbox item title: a title is a Task-title line, bounded by MAX_TITLE as post_inbox and the ledger check show.',
    wayOut: 'Keep the note as the headline and put the detail in an Inbox report body (post_inbox, bounded by MAX_INBOX_BODY_BYTES) or a workspace artifact. The tool clips after redaction, so a composed note cannot exceed the bound.',
  },
  'src/task-tools.mjs::MAX_RESULT': {
    class: 'physical-resource',
    kind: 'result-summary-budget',
    owner: 'Task tools (finish summary and the child result read-back)',
    rationale: 'The answer a parent or a person reads: the finish summary, the child result read back into the parent, and the detail persisted for a failed generation. The provider sentence a failure is classified from is read in memory *before* any clip, and only the persisted detail is cut short of this bound so the classifier marker still fits; the classification is not limited by it.',
    wayOut: 'Put the full evidence in the Inbox report body or the Task workspace and keep the summary for the verdict. The producer clips to the bound and the ledger and relay clip again at their own view bounds.',
  },
  'src/task-tools.mjs::MAX_TRANSCRIPT': {
    class: 'physical-resource',
    kind: 'model-input-budget',
    owner: 'Task tools (get_task transcript)',
    rationale: 'get_task returns the execution input and result as transcript lines. This is the budget for one read that still fits the model turn that asked for it; it is larger than a note or a summary because it reads a record that already exists rather than accepting a new write.',
    wayOut: 'Read one Task detail at a time, or open the authorized trace for the full execution. The transcript is clipped to the bound rather than refused.',
  },
  'src/task-tools.mjs::MAX_CONTINUATIONS': {
    class: 'physical-resource',
    kind: 'recovery-admission',
    not: 'a conversational turn limit, or a grant of fresh budget when a blocked execution is answered.',
    owner: 'Task tools (continueExecution, blocked-workspace recovery)',
    rationale: 'A blocked workspace can be restored and the same execution continued, and each continuation opens a fresh admission window and composes a new turn. Without a bound, a workspace that keeps disappearing could re-admit the same execution indefinitely. The bound counts continuations of that one execution, including the continuation an Inbox answer or a declined answer triggers; it is checked before a continuation spends anything.',
    wayOut: 'When the allowance is exhausted the execution is not resumed: the Task is failed with workspace_lost and the reason that the workspace was lost repeatedly. The owner restores the workspace and starts a new Task, or finishes explicitly; answering the same blocked execution again does not reset the allowance.',
  },
  'src/task-tools.mjs::MAX_CONTEXT_RECOVERIES': {
    class: 'discretionary',
    kind: 'recovery-admission',
    not: 'a model context window or a retry of transient transport errors.',
    owner: 'Task tools (watch bounded recovery ladder, #96)',
    rationale: 'On the first context_overflow in a hold epoch, the execution performs one safe context cut (preserving instructions and the Task goal) and admits one recovery attempt. A second context_overflow enters durable context_overflow_hold without consuming slots or silently retrying.',
    wayOut: 'An owner explicitly releases the hold via POST /api/tasks/:id/release-hold (which resets the recovery counter for the next bounded attempt) or cancels the Task.',
  },
  'src/task-tools.mjs::MAX_UNEXPECTED_STOP_RETRIES': {
    class: 'discretionary',
    kind: 'recovery-admission',
    not: 'Pi Durable transient generation retries (GENERATION_RETRY_POLICY) or a corrective turn on a bare final.',
    owner: 'Task tools (watch bounded recovery ladder, #96)',
    rationale: 'On the first unexpected non-model-error stop in a hold epoch, the execution admits one bounded recovery turn. A second unexpected stop enters durable unexpected_stop_hold without consuming slots or silently retrying.',
    wayOut: 'An owner explicitly releases the hold via POST /api/tasks/:id/release-hold (which resets the recovery counter for the next bounded attempt) or cancels the Task.',
  },
  'src/task-tools.mjs::MAX_REFUSAL_RETRIES': {
    class: 'discretionary',
    kind: 'recovery-admission',
    not: 'a repetition diagnostic threshold (REPEAT_FAILURE_THRESHOLD in src/execution-health.mjs) or a transient backoff.',
    owner: 'Task tools (watch bounded recovery ladder, #96)',
    rationale: 'At most two bounded recovery retries are permitted for consecutive identical normalized provider_refusal failures; the third consecutive identical refusal enters durable repeated_refusal_hold without consuming slots. Any different refusal, non-refusal failure, or material tool progress resets the streak.',
    wayOut: 'An owner explicitly releases the hold via POST /api/tasks/:id/release-hold (which resets the streak for the next bounded attempt) or cancels the Task.',
  },
  'src/task-tools.mjs::MAX_START_BACKOFF_MS': {
    class: 'discretionary',
    kind: 'retry-policy-cap',
    not: 'a refusal: it caps the wait before a refused start is attempted again, and no caller is refused because of it.',
    owner: 'Task tools (start retry backoff)',
    rationale: 'A start refused for a transient reason is attempted again after a backoff, and this is the ceiling of that backoff, so a Task cannot sit parked for an unbounded wait. The ladder itself is time and retry policy and is not inventoried; the ceiling is, because it is a named MAX_ bound in this module.',
    wayOut: 'A longer wait is a deliberate retry-policy change reviewed with the ladder in src/model-retry.mjs, never something a caller passes; the tool does not offer it as an argument.',
  },
  'src/task-tools.mjs::WAKE_OUTCOME': {
    class: 'physical-resource',
    kind: 'wake-text-budget',
    owner: 'Task tools (the wake message a parent receives from a finished child)',
    rationale: 'The child outcome text a wake hands the model, bounded so one finished child cannot consume the parent turn with its report. The wake text is rebuilt from the scoped read of one sequence, so a retry delivers the same outcome. Its name carries no magnitude word, which is why it is in the explicit INCLUDE list rather than found by the name pattern.',
    wayOut: 'Use get_task to read the full child Task; the outcome line is a summary and the full result is a bounded read of its own.',
  },
  'src/task-tools.mjs::WAKE_PROVENANCE': {
    class: 'physical-resource',
    kind: 'wake-text-budget',
    owner: 'Task tools (the wake message a parent receives from a finished child)',
    rationale: 'The review and handoff provenance a wake carries, as JSON, bounded separately from the outcome so a large provenance record cannot crowd out the outcome it explains. Explicitly included for the same reason as WAKE_OUTCOME.',
    wayOut: 'Use get_task for the child detail; the provenance in a wake is the pointer a parent needs to decide, not a copy of the record.',
  },
  'src/task-store.mjs::MAX_ACTIVE_CHILDREN': {
    class: 'physical-resource',
    kind: 'concurrency-admission',
    not: 'a consent boundary or a plan-size limit. Consent to a plan does not reserve an execution slot (#99), and a Conversation\'s own root Tasks are never counted against one Task\'s fan-out.',
    owner: 'Task ledger (openTaskStore maxActiveChildren) and the worker capacity behind it',
    rationale: 'A parent may have at most the bound\'s children queued or running at once. The count is read and the child written inside one immediate transaction, so two creates in the same turn cannot both pass it. It bounds the worker\'s own concurrent child executions, which is capacity rather than authorisation; waiting children are excluded because a child parked on a person\'s answer consumes no run.',
    wayOut: 'create_task refuses with code fan_out_cap and the two legal moves: wait for one to finish with wait_for_children, or do that work in this Task yourself. A caller that needs a different number passes maxActiveChildren once at the openTaskStore boundary; a worker-wide change is the capacity decision tracked by #99, not a per-call retry.',
  },
  'src/owner-workspace-contract.mjs::OWNER_WORKSPACE_LIMITS.branchEntries': {
    class: 'physical-resource',
    kind: 'projection-budget',
    owner: 'Owner workspace contract (quick branch Activity)',
    rationale: 'Bound one page of Chat entries examined for branch pointers, even if none are authorized, and the number of fork entries read for a private trace.',
    wayOut: 'Follow the exclusive before cursor to older publications. A truncated trace is marked; increasing the cap also needs a check against the relay response budget.',
  },
  'src/owner-workspace-contract.mjs::OWNER_WORKSPACE_LIMITS.slots': {
    class: 'physical-resource',
    kind: 'projection-budget',
    owner: 'Owner workspace contract (the delegated Task row and the relay row view)',
    rationale: 'Bounds the two execution-slot counts in a Task row\'s waiting note (#99): how many reservations a bound compares, and the bound itself. The numbers are the worker\'s own positive integers read once at its open, so this is the largest count a row can honestly carry; both projections drop a value above it instead of forwarding a number no worker could have applied.',
    wayOut: 'Execution slot counts must be safe integers, just as at worker startup. A larger wire representation would require a change to both admission and display.',
  },
  'src/view-limits.mjs::MAX_TASK_TITLE': {
    class: 'physical-resource',
    kind: 'display-cap',
    owner: 'Owner workspace contract (relay projection and the delegated owner read)',
    rationale: 'The relay clips every list and detail row title to this number and OWNER_WORKSPACE_LIMITS.title re-declares it for the delegated read. It is the transport\'s own line bound, applied independently of the producer title bound.',
    wayOut: 'A shorter title, with the obligation in `task`; the transport clips rather than refuses, so a caller that needs its whole title visible must stay inside the bound.',
  },
  'src/view-limits.mjs::MAX_TASK_INPUT': {
    class: 'physical-resource',
    kind: 'transport-cap',
    owner: 'Owner workspace contract (relay projection, owner answers, delegated owner read)',
    rationale: 'The relay clips a Task input and an owner answer to this number, OWNER_WORKSPACE_LIMITS.input re-declares it, and src/worker.mjs admits an owner answer against its own copy of the same number. It is the transport and admission bound, separate from the tool\'s assignment bound.',
    wayOut: 'Shorten the input or the answer; long prose belongs in a workspace file or an Inbox body. The relay refuses an answer above the bound, so the owner must file the detail as a report instead.',
  },
  'src/view-limits.mjs::MAX_TASK_NOTE': {
    class: 'physical-resource',
    kind: 'one-line-display-budget',
    owner: 'Owner workspace contract (relay projection and the delegated owner read)',
    rationale: 'The relay clips blocked reasons and progress notes to this number, the ledger applies it to the same rows, and OWNER_WORKSPACE_LIMITS.note re-declares it for the delegated read. Inbox item titles are not on this path: they are title-bound.',
    wayOut: 'A short headline note with the detail in an Inbox body or a workspace file; the transport clips, so a note that must be read whole does not belong in a note.',
  },
  'src/view-limits.mjs::MAX_TASK_SUMMARY': {
    class: 'physical-resource',
    kind: 'result-summary-budget',
    owner: 'Owner workspace contract (ledger finish/failure rows, relay projection and delegated owner read)',
    rationale: 'The finish summary, outcome and failure text are clipped here and written by the ledger, the relay and the owner workspace. The delegated work session declares its own result budget rather than importing this one.',
    wayOut: 'The evidence goes in an Inbox report body or a workspace artifact; the summary stays the answer. The transport clips, so a summary that must be read whole does not belong in a summary.',
  },
  'src/view-limits.mjs::MAX_TASK_PROMPT': {
    class: 'physical-resource',
    kind: 'model-input-budget',
    owner: 'Owner workspace contract (declared, not yet enforced)',
    rationale: 'A prompt budget the contract declares for a Task prompt. No module in src reads it today, so it is a declared bound without an enforcer. It is retained rather than removed because deleting an exported limit is a separate decision; the unused export is recorded as a gap in the #91 inventory slice.',
    wayOut: 'A reader that composes a Task prompt must use this bound rather than a new number; if no reader appears, remove the export deliberately and this record with it.',
  },
  'src/worker.mjs::MAX_TASK_INPUT': {
    class: 'physical-resource',
    kind: 'admission-cap',
    owner: 'Relay admission (an owner answer posted to a Task)',
    rationale: 'The relay refuses an owner answer longer than this before it reaches the turn store. It is a second declaration of the same number as src/view-limits.mjs MAX_TASK_INPUT rather than an import, so it is inventoried and classified separately.',
    wayOut: 'Shorten the answer; the full prose belongs in a report body. Raising the bound means changing the view limit and this declaration together, a reviewed edit rather than a per-call retry.',
  },
  'src/execution-health.mjs::REPEAT_FAILURE_THRESHOLD': {
    class: 'discretionary',
    kind: 'repetition-threshold',
    not: 'a wake trigger, a cancellation rule or a claim that three failures prove a stuck execution.',
    owner: 'Execution health repetition diagnostic (read-only, src/execution-health.mjs)',
    rationale: 'A streak is consecutive identical normalized operation+outcome pairs in one execution. Three failed pairs is the point where the local diagnostic offers one candidate for that streak. It starts no wake, cancellation, hold, retry or admission, and any different completed operation resets the streak. The number is a judgment about when a repetition is worth a person\'s attention, not a provider, transport or capacity fact.',
    wayOut: 'A maintainer changes the constant and the gate in test/execution-health.test.mjs deliberately. The CLI has no per-run override, so a report cannot be silenced by passing a different number.',
  },
  'src/execution-health.mjs::REPEAT_SUCCESS_THRESHOLD': {
    class: 'discretionary',
    kind: 'repetition-threshold',
    not: 'a claim that ten successful calls are wasted work, or an instruction to stop the execution.',
    owner: 'Execution health repetition diagnostic (read-only, src/execution-health.mjs)',
    rationale: 'Ten consecutive identical successful operation+outcome pairs is the success-side counterpart of the failure threshold: the diagnostic offers one candidate per streak and does nothing else. A successful result whose retained content changes breaks the streak, so an idempotent read that keeps returning the same answer is the case this exists to show.',
    wayOut: 'A maintainer changes the constant and the gate in test/execution-health.test.mjs deliberately; the CLI accepts no threshold argument.',
  },
  'src/execution-health.mjs::SLOW_INFERENCE_MS': {
    class: 'discretionary',
    kind: 'timing-threshold',
    not: 'a provider timeout, a request deadline or a claim that a slower request failed. Nothing is aborted by it.',
    owner: 'Execution health timing diagnostic (read-only, src/execution-health.mjs)',
    rationale: 'One uninterrupted assistant request measured by Pi at or above ten minutes is worth showing beside the turn. The number is a judgment: reasoning models are legitimately slow, and parallel tools are separate measurements that neither pause nor extend this clock. The report offers one bounded finding per execution and does nothing else.',
    wayOut: 'A maintainer changes the constant and the boundary gate in test/execution-timing.test.mjs deliberately. The CLI has no per-run threshold override, so a report cannot be silenced by passing a different number.',
  },
  'src/execution-health.mjs::HUNG_TOOL_MS': {
    class: 'discretionary',
    kind: 'timing-threshold',
    not: 'a cancellation rule, a hold, or proof that a tool is stuck. The worker\'s own bash ceiling is 1800 s, so a legitimate long command sits well below it.',
    owner: 'Execution health timing diagnostic (read-only, src/execution-health.mjs)',
    rationale: 'A tool call with no committed result is a hang candidate after an hour since its response ended. The start is the assistant response\'s measured end, which is the only trustworthy lower bound Pi\'s entries support; without an explicit --as-of observation time the wait is unknown and no finding is emitted.',
    wayOut: 'Rerun the diagnostic with an explicit observation time after inspecting the running call. A maintainer changes the constant and its boundary gate in test/execution-timing.test.mjs; no run can lower it.',
  },
  'src/execution-health.mjs::WHOLE_TURN_BACKSTOP_MS': {
    class: 'discretionary',
    kind: 'timing-threshold',
    not: 'an inference or tool bound, or a schedule. It exists so many legitimate operations in one turn still have an outer observation.',
    owner: 'Execution health timing diagnostic (read-only, src/execution-health.mjs)',
    rationale: 'Two hours from the turn\'s own user message to its last committed evidence (or, for an open turn, to the caller\'s explicit observation time) is a loose outer backstop. It is deliberately larger than the tool bound and much larger than any single request, so it cannot turn a legitimate long execution into a per-operation finding.',
    wayOut: 'A maintainer changes the constant and the serial-turn gate in test/execution-timing.test.mjs. The diagnostic reports the turn; it never stops, cancels or holds it.',
  },
  'src/behavioral-eval.mjs::MAX_PROMPT_CHARS': {
    class: 'physical-resource',
    kind: 'input-budget',
    not: 'a behavioral threshold, a model limit or a claim that a longer ambiguous prompt is invalid. It bounds one synthetic scenario prompt, not what an owner may send.',
    owner: 'On-demand behavioral evaluation fixture validation (src/behavioral-eval.mjs)',
    rationale: 'A scenario prompt is a synthetic first move sent to a live provider; four thousand characters is long enough to describe routing, clarification or completion and short enough that a fixture cannot become a pasted transcript or an unbounded paid request.',
    wayOut: 'Write a shorter synthetic scenario, or raise the bound deliberately with the fixture test in test/behavioral-eval.test.mjs; a real private recording belongs outside the repository and is passed with --scenarios.',
  },
  'src/behavioral-eval.mjs::DEFAULT_MAX_OUTPUT_TOKENS': {
    class: 'physical-resource',
    kind: 'response-budget',
    not: 'a model context window or a promise about what the provider bills. The request still needs an explicit --max-output-tokens to differ from it.',
    owner: 'On-demand behavioral evaluation provider request (src/behavioral-eval.mjs)',
    rationale: 'One scenario asks for one first move, so a 4096-token ceiling is enough for a routing call, a question or a finish summary while keeping an accidental live run bounded. The CLI caps it again at the model catalog ceiling.',
    wayOut: 'Pass --max-output-tokens for a reviewed larger ceiling, or probe the provider outside this lane; a truncated answer is reported unmeasured rather than read as a behavior change.',
  },
  'src/execution-health-view.mjs::MAX_HEALTH_CANDIDATES': {
    class: 'physical-resource', kind: 'projection-budget', owner: 'Task detail execution-health projection (read-only, src/execution-health-view.mjs)',
    rationale: 'The health half of one authorized Task detail read carries at most this many repetition candidates. The total travels beside the list, so a bounded projection never reads as the whole evidence, and the same cap is re-checked by the relay before it forwards the field.',
    wayOut: 'Open the local execution-health diagnostic over the worker store for the complete candidate list; the Task detail is a summary, not the ledger of candidates.',
  },
  'src/execution-health-view.mjs::MAX_HEALTH_PENDING': {
    class: 'physical-resource', kind: 'projection-budget', owner: 'Task detail execution-health projection (read-only, src/execution-health-view.mjs)',
    rationale: 'Bound the pending calls one execution projection carries. A pending call is a diagnostic observation with a tool name and a measured wait, never a command or output, and the total is forwarded so a capped list is visible as capped.',
    wayOut: 'Read the retained transcript for every call; the health projection intentionally carries only the newest pending calls.',
  },
  'src/execution-health-view.mjs::MAX_HEALTH_FINDINGS': {
    class: 'physical-resource', kind: 'projection-budget', owner: 'Task detail execution-health projection (read-only, src/execution-health-view.mjs)',
    rationale: 'Bound the timing findings one execution projection carries; each is a kind and its threshold, so a long execution cannot grow the detail without limit. The total travels beside the list.',
    wayOut: 'Run the execution-timing diagnostic over the worker store for the complete finding list; the pane states when it shows only the newest.',
  },
  'src/execution-health-view.mjs::MAX_HEALTH_TOOL_NAME': {
    class: 'physical-resource', kind: 'one-line-display-budget', owner: 'Task detail execution-health projection (read-only, src/execution-health-view.mjs)',
    rationale: 'A tool name is the only free-form string in the projection and it names the row a reader already sees in the transcript. It is clipped here and re-bounded by the relay, so a tool cannot use its name to grow the detail or write a second line into it.',
    wayOut: 'Read the call’s transcript row for its own name and arguments; the health projection keeps the evidence line short.',
  },
  'src/execution-health-view.mjs::MAX_HEALTH_TIMESTAMP': {
    class: 'external-fact', kind: 'wire-bound', owner: 'Task detail execution-health projection (read-only, src/execution-health-view.mjs)',
    rationale: 'The largest instant an ECMAScript Date can represent. The workspace draws a retained timestamp through toISOString(), which throws outside it, so the projection refuses such a value and the relay checks the same bound before the browser sees it. It is a fact about the language’s date range, not a judgment about an execution.',
    wayOut: 'Read the retained entry pointer instead of the instant; an unnamed time is drawn as unknown, never clamped to a nearby date.',
  },
  'src/plan-declaration.mjs::MAX_PLAN_TASKS': {
    class: 'consent',
    kind: 'plan-size-bound',
    not: 'an execution-slot reservation (#99) or an admission grant; a filed plan still admits only within worker capacity.',
    owner: 'Declarative plan validator & Board batch compiler (src/plan-declaration.mjs, #95)',
    rationale: 'Caps one declarative plan batch at 100 entries before any Board write, matching @vercel/board POST /tasks/batch (TASK_BATCH_MAX) and bounding the work an owner consents to in a single plan.',
    wayOut: 'Split larger work across explicit separate plans; oversized declarations are refused with plan_too_large before writing.',
  },
  'src/plan-declaration.mjs::MAX_PLAN_NEEDS': {
    class: 'external-fact',
    kind: 'dependency-fan-in-bound',
    not: 'a plan-size bound or a cycle check limit.',
    owner: 'Declarative plan validator & Board batch compiler (src/plan-declaration.mjs, #95)',
    rationale: 'Matches the @vercel/board local backend cap of 20 same-Board dependencies per task so invalid fan-in is refused before any write.',
    wayOut: 'Group wide fan-in behind an intermediate step or split into bounded stages.',
  },
  'src/plan-declaration.mjs::MAX_PLAN_ASSIGNMENT': {
    class: 'physical-resource',
    kind: 'model-input-budget',
    not: 'a transcript or artifact budget.',
    owner: 'Declarative plan validator & Board batch compiler (src/plan-declaration.mjs, #95)',
    rationale: 'Bounds each compiled step assignment text to 4000 characters so the Task ledger and the Board 10,000-character root message limit still fit #98 assignment metadata.',
    wayOut: 'Keep step assignments concise and place detailed specifications in repository or workspace files.',
  },
  'src/plan-declaration.mjs::MAX_PLAN_IDEMPOTENCY_KEY': {
    class: 'physical-resource',
    kind: 'idempotency-key-budget',
    not: 'a Board batch ID length limit (200 chars); the derived batch ID hashes the key.',
    owner: 'Declarative plan validator & Board batch compiler (src/plan-declaration.mjs, #95)',
    rationale: 'Bounds the caller-supplied plan idempotencyKey to 128 printable characters, matching src/inbox-store.mjs MAX_IDEMPOTENCY_KEY.',
    wayOut: 'Pass a compact opaque key or hash up to 128 characters.',
  },
  'src/surface-continuity.mjs::MAX_CONTINUITY_AGE_MS': {
    class: 'discretionary', kind: 'retention-window', owner: 'Cross-surface continuity store (src/surface-continuity.mjs)',
    rationale: 'Maximum age (24h) for which an outbound notification/message correlation remains valid for reply-to resolution before failing closed as expired.',
    wayOut: 'Pass an explicit expiresAt when recording an entry or adjust MAX_CONTINUITY_AGE_MS deliberately with a continuity expiry test.',
  },
  'src/surface-continuity.mjs::MAX_CONTINUITY_RECENT_WINDOW_MS': {
    class: 'discretionary', kind: 'recency-window', owner: 'Cross-surface continuity store (src/surface-continuity.mjs)',
    rationale: 'Bounded recency window (30m) for resolving follow-up DMs when explicit reply-to metadata is absent; strictly shorter than the 24h reply-to window so stale references are never guessed.',
    wayOut: 'Reply directly to the outbound notification message to use the 24h reply-to window, or pass recentWindowMs at store open.',
  },
  'src/surface-continuity.mjs::MAX_CONTINUITY_RECORDS': {
    class: 'physical-resource', kind: 'retention-budget', owner: 'Cross-surface continuity store (src/surface-continuity.mjs)',
    rationale: 'Caps retained outbound correlation rows in continuity.sqlite so durable storage stays bounded regardless of messaging volume.',
    wayOut: 'Treat evicted older correlations as unavailable (no_reference); adjust maxRecords at store open if higher retention is required.',
  },
  'src/surface-continuity.mjs::MAX_CONTINUITY_SUMMARY_CHARS': {
    class: 'physical-resource', kind: 'model-input-budget', owner: 'Cross-surface continuity store (src/surface-continuity.mjs)',
    rationale: 'Bounds each stored redacted summary line so outbound correlation records never mirror full transcripts across surfaces.',
    wayOut: 'Open the originating Task or Inbox item directly on its authorized surface for full detail.',
  },
  'src/surface-continuity.mjs::MAX_CONTINUITY_CONTEXT_CHARS': {
    class: 'physical-resource', kind: 'model-input-budget', owner: 'Cross-surface continuity store (src/surface-continuity.mjs)',
    rationale: 'Bounds the context-only continuity banner prepended to an inbound DM turn before admission signing.',
    wayOut: 'Keep referenced titles concise; full transcripts are never copied into the banner.',
  },
  'src/surface-continuity.mjs::MAX_CONTINUITY_REFERENCE_CHARS': {
    class: 'physical-resource', kind: 'message-budget', owner: 'Cross-surface continuity store (src/surface-continuity.mjs)',
    rationale: 'Bounds the single plain line that names the referenced work back to the user on their own DM surface, so the visible reference stays one bounded sentence and never competes with the answer.',
    wayOut: 'Reply directly to the specific notification to name it precisely; a long title is clipped inside the same budget rather than the line growing.',
  },
  'src/surface-continuity.mjs::MAX_CANDIDATES': {
    class: 'discretionary', kind: 'display-cap', owner: 'Cross-surface continuity store (src/surface-continuity.mjs)',
    rationale: 'Caps the number of candidate titles/IDs returned in an ambiguous-continuity clarification note.',
    wayOut: 'Reply directly to the specific outbound notification message when many notifications are active at once.',
  },
  'src/inbox-decision.mjs::MIN_INBOX_CHOICES': {
    class: 'discretionary', kind: 'choice-cardinality-bound', owner: 'Typed Inbox decisions (src/inbox-decision.mjs)',
    rationale: 'A typed decision offer requires at least two distinct choices so the owner has a real decision rather than a single pre-baked confirmation.',
    wayOut: 'Omit `choices` for open-ended questions or reports that only need free text or a decline.',
  },
  'src/inbox-decision.mjs::MAX_INBOX_CHOICES': {
    class: 'discretionary', kind: 'choice-cardinality-bound', owner: 'Typed Inbox decisions (src/inbox-decision.mjs)',
    rationale: 'Caps typed Inbox choices at three concise options so an offer remains scannable and unambiguous in Inbox and Task detail.',
    wayOut: 'Put detailed comparison options in the Markdown `body` and ask an open-ended question without `choices`, or split large decisions.',
  },
  'src/inbox-decision.mjs::MAX_CHOICE_LABEL': {
    class: 'physical-resource', kind: 'one-line-display-budget', owner: 'Typed Inbox decisions (src/inbox-decision.mjs)',
    rationale: 'Bounds each choice label to one compact line in the Inbox radio picker, relay projection, and Task detail decision receipt.',
    wayOut: 'Keep the label short and put option trade-offs in the Markdown `body`.',
  },
  'src/inbox-decision.mjs::MAX_OFFER_AUDIENCE': {
    class: 'physical-resource', kind: 'projection-budget', owner: 'Typed Inbox decisions (src/inbox-decision.mjs)',
    rationale: 'Bounds the number of authorized principals listed on one Inbox offer’s audience metadata.',
    wayOut: 'Default to the Task owner principal (`[owner]`) or target a smaller explicit principal list.',
  },
};

// Known bounds the name pattern cannot see. Each is a deliberate, named exception with the reason it exists.
export const INCLUDE = [
  { key: 'src/task-store.mjs::CLAIM_CANDIDATE_BATCH', reason: 'claim query page size without a magnitude word' },
  { key: 'src/task-tools.mjs::WAKE_OUTCOME', reason: 'the child outcome line in a wake message; the name carries no magnitude word' },
  { key: 'src/task-tools.mjs::WAKE_PROVENANCE', reason: 'the review and handoff provenance in a wake message; the name carries no magnitude word' },
  { key: 'src/execution-health.mjs::REPEAT_FAILURE_THRESHOLD', reason: 'the failed-repetition threshold for the read-only #96 diagnostic; it carries no magnitude word and is inventoried explicitly so the number is reviewable' },
  { key: 'src/execution-health.mjs::REPEAT_SUCCESS_THRESHOLD', reason: 'the successful-repetition threshold for the read-only #96 diagnostic; it carries no magnitude word and is inventoried explicitly so the number is reviewable' },
  { key: 'src/execution-health.mjs::SLOW_INFERENCE_MS', reason: 'the uninterrupted-inference threshold for the read-only #96 timing diagnostic; it is a named time-policy constant outside the magnitude pattern and is inventoried explicitly so the number is reviewable' },
  { key: 'src/execution-health.mjs::HUNG_TOOL_MS', reason: 'the pending-tool threshold for the read-only #96 timing diagnostic; it is a named time-policy constant outside the magnitude pattern and is inventoried explicitly so the number is reviewable' },
  { key: 'src/execution-health.mjs::WHOLE_TURN_BACKSTOP_MS', reason: 'the whole-turn outer threshold for the read-only #96 timing diagnostic; it is a named time-policy constant outside the magnitude pattern and is inventoried explicitly so the number is reviewable' },
];

// Pattern matches that are not bounds. Each needs a reason, and the check reports an exclusion whose key is gone.
export const EXCLUDE = {
  'src/owner-workspace-contract.mjs::OWNER_WORKSPACE_LIMITS.bodyVersion': 'the Inbox body format version, not a bound: it moves with a format change, not with a size budget',
};

// The two cross-layer questions issue #91 asks to settle before changing a number. These are recorded findings, not a
// machine-checked claim: the behaviour is proven by the behavioural gates named on each one.
export const INVESTIGATIONS = [
  {
    title: 'MAX_NOTE across producer, ledger, transport and UI',
    finding: [
      'Producer: src/task-tools.mjs MAX_NOTE bounds report_progress notes, block reasons and failure reasons. The tool normalises with boundedPlain(redact(value), MAX_NOTE), and continueExecution clips a restored-workspace note the same way.',
      'Ledger: src/task-store.mjs imports the bound as MAX_TASK_NOTE from src/view-limits.mjs and applies plain(text, MAX_NOTE) to Task events, block reasons and progress rows. No TEXT column in the ledger carries a length CHECK, so the bound is enforced by the writers and projections, not by SQLite.',
      'Transport: src/relay.mjs clips blocked and progress fields at MAX_TASK_NOTE; src/owner-workspace-contract.mjs re-declares it as OWNER_WORKSPACE_LIMITS.note for the delegated owner read. Inbox item titles are not on this path: post_inbox, the ledger and the relay all bound a title with MAX_TITLE, a different line.',
      'UI: web/features/tasks/model.ts renders the note text the relay or the owner-workspace document delivered; it adds no numeric note cap of its own, so the workspace cannot truncate below the transport bound.',
      'Verdict: one reader-facing line budget implemented at the producer, the ledger and two transports. The producer and ledger half is proven by the real pod test; the relay half by the real relay test; neither is inferred from two constants having the same value.',
    ],
    gates: ['limit-inventory test: the Task tools clip a progress note and refuse an over-long Inbox title', 'limit-inventory test: the relay projects Task rows and details at the published display bounds'],
  },
  {
    title: 'MAX_RESULT across producer, ledger, transport and UI',
    finding: [
      'Producer: src/task-tools.mjs MAX_RESULT bounds the finish summary and the conversation text read back from a child. The provider sentence that classifies a failed generation is read in memory before any clip, and only the persisted detail is clipped short of the bound so the classifier marker fits.',
      'Ledger: src/task-store.mjs imports the bound as MAX_TASK_SUMMARY and applies plain(summary, MAX_SUMMARY) to finish, outcome, failure and review summaries. The stored columns are plain TEXT with no length CHECK, so the bound is enforced at these call sites.',
      'Transport: src/relay.mjs clips outcome and failure at MAX_TASK_SUMMARY; the owner-workspace contract declares the same bound as OWNER_WORKSPACE_LIMITS.summary for the delegated read. src/work-sessions.mjs declares its own result budget for a delegated work session result rather than importing the Task one.',
      'UI: web/features/tasks/model.ts renders the summary text as delivered, with no independent numeric cap; long evidence is expected to arrive as an Inbox body or an artifact rather than a longer summary.',
      'Verdict: one result budget for Task summaries, implemented at the producer, the ledger and two reads, with a separate budget for delegated work sessions. The relay projection is proven against the real relay; the ledger against the real store.',
    ],
    gates: ['limit-inventory test: the Task tools clip a progress note and refuse an over-long Inbox title (ledger row caps)', 'limit-inventory test: the relay projects Task rows and details at the published display bounds'],
  },
];

// Untouched legacy limits, per file: the initializer expression each was accepted at. Accepting a new limit here is a
// deliberate edit a reviewer sees; the list is expected to shrink as limits are classified.
export const LEGACY_BASELINE = {
  "src/authority.mjs": {
    "MAX_ACTION": "64",
    "MAX_INPUT_BYTES": "16 * 1024",
    "MAX_SKEW_MS": "2 * 60_000",
    "MAX_TOKEN_BYTES": "4096",
    "MAX_TTL_MS": "30 * 60_000"
  },
  "src/blueprint-store.mjs": {
    "BLUEPRINT_WIRE_LIMIT": "2 * 1024 * 1024",
    "MAX_BUNDLE_BYTES": "256 * 1024",
    "MAX_BUNDLE_FILES": "1 + MAX_BLUEPRINTS * MAX_BLUEPRINT_FILES",
    "MAX_FILE_BYTES": "64 * 1024",
    "MAX_REVISIONS": "128"
  },
  "src/board-projection.mjs": {
    "MAX_BACKOFF_MS": "60_000",
    "OUTBOX_LIMIT": "5_000",
    "PASS_LIMIT": "25",
    "SEED_LIMIT": "200"
  },
  "src/browser-tools.mjs": {
    "MAX_ELEMENTS": "120",
    "MAX_PAGE_TEXT": "1500",
    "MAX_SHOT_BASE64": "4_000_000",
    "MAX_SNAPSHOT": "6000",
    "MAX_URL": "2048"
  },
  "src/capabilities.mjs": {
    "MAX_AGENT_FILES": "16",
    "MAX_BLUEPRINT_FILES": "8",
    "MAX_BLUEPRINT_TOOLS": "64",
    "MAX_BUILTIN_INSTRUCTIONS": "4000",
    "MAX_INSTRUCTIONS": "4000",
    "MAX_JSON_BYTES": "8 * 1024",
    "MAX_SKILLS": "12",
    "MAX_SKILL_DEPTH": "2",
    "MAX_SKILL_DESCRIPTION": "1024",
    "MAX_SKILL_DIRECTORIES": "256",
    "MAX_SKILL_FILE_BYTES": "64 * 1024",
    "MAX_SKILL_SECTION_CHARS": "2500",
    "MAX_SUMMARY": "160",
    "MAX_TOOLS": "128",
    "MAX_WALK_UP": "16"
  },
  "src/conversation-context-extension.mjs": {
    "APPEND_MAX_PAGES": "4"
  },
  "src/conversations.mjs": {
    "CONVERSATION_LIMITS.default": "20",
    "CONVERSATION_LIMITS.max": "50"
  },
  "src/dashboard.mjs": {
    "MAX_HISTORY": "20",
    "MAX_SPEC_BYTES": "16_384",
    "MAX_TEXT": "2_000",
    "MAX_TITLE": "120",
    "MAX_WIDGETS": "20"
  },
  "src/device-auth.mjs": {
    "MAX_JWT_BYTES": "8192"
  },
  "src/discord.mjs": {
    "MAX_INPUT_UNITS": "4000",
    "MAX_SEND_UNITS": "2000"
  },
  "src/global-context.mjs": {
    "GLOBAL_CONTEXT_WIRE_LIMIT": "2 * 1024 * 1024",
    "MAX_BUNDLE_BYTES": "256 * 1024",
    "MAX_FILES": "128",
    "MAX_FILE_BYTES": "64 * 1024",
    "MAX_REVISIONS": "128"
  },
  "src/inbox-body.mjs": {
    "MAX_INBOX_BODY_BYTES": "16 * 1024",
    "MAX_INBOX_BODY_IMAGES": "8",
    "MAX_INBOX_BODY_PAYLOAD": "64 * 1024",
    "MAX_INBOX_BODY_SOURCE": "512"
  },
  "src/inbox-drain.mjs": {
    "MAX_REPORTED": "512"
  },
  "src/inbox-store.mjs": {
    "MAX_ANSWER": "4000",
    "MAX_ATTEMPT_DELAY": "60_000",
    "MAX_CONTINUATION": "4000",
    "MAX_IDEMPOTENCY_KEY": "128",
    "MAX_OPEN_QUESTIONS": "50",
    "MAX_PROMPT": "2000",
    "MAX_PROMPT_JSON": "2500",
    "MAX_QUESTION_HISTORY": "100"
  },
  "src/live-tool-output.mjs": {
    "MAX_LIVE_TOOL_OUTPUT": "4000"
  },
  "src/mcp-config.mjs": {
    "MAX_SERVERS": "8",
    "MAX_TOOLS": "96",
    "MAX_TOOLS_PER_SERVER": "48"
  },
  "src/mcp.mjs": {
    "MAX_IMAGE_BASE64": "4_000_000",
    "MAX_SAVED_BYTES": "1_000_000",
    "MAX_SAVED_PER_CALL": "4_000_000"
  },
  "src/memini-client.mjs": {
    "MAX_NAMESPACE_BYTES": "256",
    "MAX_RESPONSE_BYTES": "4 * 1024 * 1024"
  },
  "src/memini.mjs": {
    "MAX_QUERY": "2000",
    "MIN_TEXT": "12",
    "RECALL_LIMIT": "3"
  },
  "src/model-retry.mjs": {
    "MAX_QUOTA_COOLDOWN_MS": "60 * 60_000",
    "MIN_QUOTA_COOLDOWN_MS": "60_000"
  },
  "src/owner-workspace-contract.mjs": {
    "OWNER_WORKSPACE_LIMITS.blueprint": "64",
    "OWNER_WORKSPACE_LIMITS.blueprints": "32",
    "OWNER_WORKSPACE_LIMITS.bodyBytes": "MAX_INBOX_BODY_BYTES",
    "OWNER_WORKSPACE_LIMITS.bodyImages": "MAX_INBOX_BODY_IMAGES",
    "OWNER_WORKSPACE_LIMITS.bodyPayload": "MAX_INBOX_BODY_PAYLOAD",
    "OWNER_WORKSPACE_LIMITS.bodySource": "MAX_INBOX_BODY_SOURCE",
    "OWNER_WORKSPACE_LIMITS.cursorDigits": "16",
    "OWNER_WORKSPACE_LIMITS.filterText": "120",
    "OWNER_WORKSPACE_LIMITS.input": "MAX_TASK_INPUT",
    "OWNER_WORKSPACE_LIMITS.note": "MAX_TASK_NOTE",
    "OWNER_WORKSPACE_LIMITS.originTurn": "128",
    "OWNER_WORKSPACE_LIMITS.previewAssetBytes": "MAX_PREVIEW_ASSET_BYTES",
    "OWNER_WORKSPACE_LIMITS.previewAssetEnvelope": "4 * Math.ceil(MAX_PREVIEW_ASSET_BYTES / 3) + 512",
    "OWNER_WORKSPACE_LIMITS.summary": "MAX_TASK_SUMMARY",
    "OWNER_WORKSPACE_LIMITS.tasks": "MAX_TASK_LIST",
    "OWNER_WORKSPACE_LIMITS.text": "4000",
    "OWNER_WORKSPACE_LIMITS.timestamp": "40",
    "OWNER_WORKSPACE_LIMITS.title": "MAX_TASK_TITLE"
  },
  "src/preview-image.mjs": {
    "MAX_PREVIEW_ASSET_BYTES": "512 * 1024",
    "MAX_PREVIEW_ASSET_PIXELS": "2_400_000",
    "MAX_PREVIEW_ASSET_SIDE": "2400",
    "MAX_PREVIEW_TASK_ASSETS": "32",
    "MAX_PREVIEW_TASK_BYTES": "6 * 1024 * 1024"
  },
  "src/profile-health.mjs": {
    "MAX_REASON": "300",
    "MAX_TASK_ID": "64",
    "SAFE_MAX": "BigInt(Number.MAX_SAFE_INTEGER)",
    "SAFE_MIN": "BigInt(Number.MIN_SAFE_INTEGER)"
  },
  "src/protocol.mjs": {
    "HEALTHZ_BODY_LIMIT": "1024"
  },
  "src/relay-next-workspace.mjs": {
    "MAX_FILES": "512",
    "MAX_FILE_BYTES": "4 * 1024 * 1024",
    "MAX_TOTAL_BYTES": "32 * 1024 * 1024"
  },
  "src/relay-proxy.mjs": {
    "MAX_DEVICE_BODY": "32 * 1024",
    "MAX_PAIRINGS": "32",
    "MAX_PENDING": "32",
    "MAX_RUNTIME_BODY": "64 * 1024",
    "MAX_SUBMISSION_TEXT": "4000"
  },
  "src/relay-workspace.mjs": {
    "MAX_NEXT_BUILDS": "3",
    "MAX_NEXT_BYTES": "16 * 1024 * 1024",
    "MAX_NEXT_OWNERS": "8"
  },
  "src/relay.mjs": {
    "AGENT_WORKSPACE_MAX_BYTES": "1_048_576",
    "AGENT_WORKSPACE_MAX_QUERY": "2048",
    "AGENT_WORKSPACE_MAX_SEGMENTS": "4",
    "MAX_INBOX_PROMPT": "2000",
    "MAX_LOGIN_FAILURES": "10",
    "MAX_PROMPT_IMAGES": "4",
    "MAX_TURN_BLOB_BYTES": "8_000_000",
    "MAX_TURN_BODY_BYTES": "32 * 1024 + MAX_TURN_IMAGE_BYTES",
    "MAX_TURN_IMAGE_BYTES": "12_000_000"
  },
  "src/remote-env.mjs": {
    "MAX_TARGETS": "8"
  },
  "src/rtk-rewrite.mjs": {
    "MAX_COMMAND": "32_000"
  },
  "src/runtime-companion.mjs": {
    "OUTPUT_LIMIT": "8_000"
  },
  "src/speech.mjs": {
    "MAX_SPEECH_TEXT": "1000",
    "MAX_VOICE_BYTES": "2 * 1024 * 1024",
    "MAX_VOICE_SECONDS": "60"
  },
  "src/subscription-usage.mjs": {
    "MAX_ACCOUNTS": "3",
    "MAX_BYTES": "192 * 1024",
    "MAX_SERIES": "512",
    "MAX_WINDOWS": "8"
  },
  "src/task-git.mjs": {
    "MAX_GIT_OUTPUT": "4 * 1024 * 1024"
  },
  "src/task-steer.mjs": {
    "MAX_DEDUPE": "128",
    "MAX_PENDING_STEERS": "8",
    "MAX_STEERS_PER_MINUTE": "10",
    "MAX_STEER_TEXT": "2000"
  },
  "src/task-store.mjs": {
    "ACTIVE_LIMIT": "100",
    "MAX_CONTEXT": "4000",
    "MAX_NOTICES": "8",
    "MAX_RESOLVED_ITEMS": "10"
  },
  "src/task-update.mjs": {
    "MAX_EVENT": "200",
    "MAX_SUMMARY": "1000",
    "MAX_TITLE": "200"
  },
  "src/task-wait.mjs": {
    "MAX_SCAN": "32"
  },
  "src/telegram-document.mjs": {
    "MAX_DOCUMENT_BASE64": "Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4",
    "MAX_DOCUMENT_BYTES": "8_000_000"
  },
  "src/telegram-image.mjs": {
    "MAX_IMAGE_BYTES": "3_300_000"
  },
  "src/telegram-room.mjs": {
    "ROOM_BACKLOG_LIMIT": "4"
  },
  "src/telegram-xmpp.mjs": {
    "MAX_RESPONSE": "150_000"
  },
  "src/telegram.mjs": {
    "MAX_INPUT_UNITS": "4000",
    "MAX_SEND_UNITS": "4096"
  },
  "src/tool-transcript.mjs": {
    "MAX_TOOL_ARGS": "2000",
    "MAX_TOOL_DIFF": "6000",
    "MAX_TOOL_OUTPUT": "6000"
  },
  "src/turn-store.mjs": {
    "MAX_ADMISSION": "4096",
    "MAX_HISTORY_LIMIT": "100",
    "MAX_IMAGE_INDEX": "999",
    "MAX_LIVE_BYTES": "256 * 1024",
    "MAX_LIVE_TURNS": "100",
    "MAX_NOTICES": "8",
    "MAX_OUTPUT": "32_000",
    "MAX_PROMPT_IMAGES": "4",
    "MAX_STORED_IMAGE_BYTES": "8_000_000",
    "MAX_TRANSCRIPT_BYTES": "512 * 1024",
    "MAX_TURN_IMAGES": "100"
  },
  "src/view-limits.mjs": {
    "MAX_LIVE_STREAM": "16_000",
    "MAX_TASK_ITEMS": "20",
    "MAX_TASK_LIST": "100",
    "MAX_TASK_PROGRESS": "50",
    "MAX_TOOL_DIAGNOSTICS": "20",
    "MAX_TOOL_IMAGES": "2",
    "MAX_TOOL_IMAGE_BASE64": "4_500_000",
    "MAX_TURN_HISTORY": "30",
    "MAX_TURN_IMAGE_BASE64": "8_000_000",
    "MAX_TURN_INPUT": "4000",
    "MAX_TURN_TOOLS": "24"
  },
  "src/work-blueprints.mjs": {
    "MAX_BLUEPRINTS": "24",
    "MAX_BUNDLE_BYTES": "64 * 1024",
    "MAX_DESCRIPTION": "160",
    "MAX_FILES": "8",
    "MAX_FILE_BYTES": "16 * 1024",
    "MAX_INSTRUCTIONS": "4000",
    "MAX_LEGACY_BLUEPRINTS": "12",
    "MAX_MANIFEST_BYTES": "32 * 1024",
    "MAX_PROFILES": "16",
    "MAX_TOOLS": "64",
    "TASK_CATALOG_LIMIT": "MAX_BLUEPRINTS + MAX_LEGACY_BLUEPRINTS"
  },
  "src/work-sessions.mjs": {
    "MAX_PER_TURN": "4",
    "MAX_QUESTION": "2000",
    "MAX_QUESTION_RECEIPT_BYTES": "1024",
    "MAX_RECENT": "64",
    "MAX_RESULT": "2500",
    "MAX_TASK": "4000",
    "MAX_TITLE": "120"
  },
  "src/worker-device.mjs": {
    "MAX_CLAIMS": "8",
    "MAX_RUNTIMES": "8",
    "MAX_SUBMISSION_BYTES": "32 * 1024",
    "MAX_SUBMISSION_TEXT": "4000",
    "MAX_TIMEOUT_MS": "120_000"
  },
  "src/worker-runtime.mjs": {
    "MAX_PROXY_CATALOG_BYTES": "512 * 1024",
    "MAX_RUNTIME_SCOPES": "8"
  },
  "src/worker.mjs": {
    "MAX_BODY_BYTES": "38 * 1024",
    "MAX_INBOX_ANSWER": "4000",
    "MAX_INSTRUCTION_UNITS": "4000",
    "MAX_OWNERS": "64",
    "MAX_PRIVATE_BODY_BYTES": "32 * 1024",
    "MAX_TASK_BODY_BYTES": "64 * 1024",
    "MAX_TURN_BODY_BYTES": "MAX_BODY_BYTES + Math.max(MAX_TURN_IMAGE_BYTES, MAX_TURN_DOCUMENT_BYTES)",
    "MAX_TURN_DOCUMENT_BYTES": "MAX_DOCUMENT_BASE64 + 64 * 1024",
    "MAX_TURN_ENTRIES": "200",
    "MAX_TURN_ENTRY_BATCH": "100",
    "MAX_TURN_IMAGE_BYTES": "12_000_000",
    "MAX_USAGE_BACKFILL": "10"
  },
  "src/workspace-artifact.mjs": {
    "WORKSPACE_NEXT_ARTIFACT_LIMIT": "WORKSPACE_NEXT_WIRE_LIMIT + 8192"
  },
  "src/workspace-events-contract.mjs": {
    "MAX_EVENT_TOPICS": "16",
    "MAX_FRAME_BYTES": "2048",
    "MAX_REVISION": "Number.MAX_SAFE_INTEGER",
    "MAX_STREAMS_PER_RELAY": "32",
    "MAX_STREAMS_PER_SCOPE": "4",
    "MAX_WORKER_EVENT_TOPICS": "MAX_EVENT_TOPICS - 1",
    "MAX_WORKER_STREAMS": "32",
    "MAX_WORKER_STREAMS_PER_SCOPE": "4",
    "STREAM_MAX_PENDING_BYTES": "64 * 1024"
  },
  "src/workspace-release.mjs": {
    "MAX_BASE64_FILE": "Math.ceil(WORKSPACE_NEXT_LIMITS.fileBytes / 3) * 4",
    "MAX_BASE64_TOTAL": "Math.ceil(WORKSPACE_NEXT_LIMITS.totalBytes / 3) * 4",
    "MAX_NAME_BYTES": "512",
    "WORKSPACE_NEXT_LIMITS.fileBytes": "1024 * 1024",
    "WORKSPACE_NEXT_LIMITS.files": "128",
    "WORKSPACE_NEXT_LIMITS.totalBytes": "3 * 1024 * 1024",
    "WORKSPACE_NEXT_WIRE_LIMIT": "5 * 1024 * 1024"
  }
};
