# Blueprint suggestion shadow evaluation (#105)

**No-go for a consumer.** The [#97 coordination benchmark](../board/README.md#coordination-benchmark)
measured deterministic coordination first. Here the only question is which Blueprint might fit a new
unpinned Task. The offline replies, labels and caller grants are synthetic. The [live trials](#live-shadow-trials)
use the same host contract and synthetic grants, but measure fresh model replies.

From the repository root with dependencies installed (Node 24):

```sh
node pilots/shadow/evaluate.mjs
node --test test/shadow-evaluation.test.mjs test/shadow-worker-parity.test.mjs
```

The first command prints a local JSON report to stdout. No configuration, network, credentials,
live model, tool dispatch or durable evidence store is involved. Nothing in production imports the pilot.
The [cases](evaluate.mjs) are ordered by scenario number, with a work description, manually chosen
label (null means keep the default) and a scripted answer or fault. Do not feed it private data.

Each case creates a private Task twice in separate in-memory SQLite ledgers. The observer is absent
on the first pass. On the second it starts only after the ledger returns a queued acknowledgement,
not a simulated network delivery. The host claims the Task without awaiting the observer. The runner
checks the acknowledged Task ID and presence of an execution ID, then compares every other claim
field against the first pass. Only the evaluator awaits the verdict. This proves parity through claim,
not worker execution or user-visible acknowledgement timing.

The separate [paired worker test](../../test/shadow-worker-parity.test.mjs) starts fresh loopback
relay and fixture worker processes for each pass. It sends the same authenticated unpinned
`create_task` turn with observation off and on. Only after the HTTP turn acknowledgement,
successful tool call and committed queued Task does the test call `observe` as the synthetic
reader. A gated Task holds the only slot until the test releases it without awaiting a verdict.
For the timeout case the test advances the observer timer only **after** Pi finishes the Task.
This checks ordering, not elapsed time.

Provider failure, malformed and out-of-set replies, timeout and a valid `document` suggestion
must all leave the default route unchanged. The test checks the worker ledger against Pi's
recorded start submission and compares terminal rows apart from generated identities and
timestamps. The fixture reports the model and reasoning selection through `finish`. Neither
process runs the observer; this is test-side evidence, not a production integration.

[The observer](observer.mjs) follows the [decision question contract](https://github.com/infinitary-labs/infinitary-apps/blob/5569c40/primitives/decision-questions.md#L35-L39).
The fixture grants author implement/document and reader document only. Unknown callers and explicit
Blueprint, revision, profile or model pins skip observation. No policy, known edge, permission or tool
is selected. The fixture receives a system question with the allowed IDs, a synthetic user message
and an abort signal. Only an exact option answers. Explicit abstention and failures both retain the
default, but have separate outcomes. The 100 ms timer bounds asynchronous waiting and signals abort;
it cannot preempt synchronous JavaScript or force an uncooperative implementation to stop.

The evidence rows use [#90 composition identity](../../docs/prompt-evidence.md): the actual system
question including version and options, with no tools. The input is not part of that fingerprint.
Rows contain public fixture IDs, label, contract, version, fingerprint, source, model, bounded verdict
and reason, timeout, elapsed milliseconds and additional USD. No input, arbitrary reply, error text,
abort detail or ledger row is emitted. This is local evidence only, **not** a #104 execution view
or behavioral evaluation.

| Caller | Default correct | Hypothetical suggestion or default correct | Correct / answered | Abstained | Failed | Example total / max ms | Added USD |
| --- | --- | --- | --- | --- | --- | --- | --- |
| author | 1/5 | 2/5 | 1/2 | 1 | 2 (timeout, provider) | 103.14 / 100.73 | 0 |
| reader | 2/6 | 3/6 | 1/1 | 1 | 4 (out-of-set, cancelled, schema, no-model) | 1.86 / 0.39 | 0 |

Counts include injected faults. The hypothetical score substitutes a valid answer only on paper.
Elapsed time covers question construction through verdict, including failures, not ledger work;
it varies by run and the author total is dominated by the intentional timeout. Observer-off adds
no question time or cost. Scripted calls have no billable inference; live costs are unknown.

## Live shadow trials

The [runner](live.mjs) makes 24 sequential calls, each with a fresh OpenCode Go session, no tools, no
client retries, a 30 s bound and at most 512 output tokens. Ctrl-C cancels observation. It uses
`opencode-go/deepseek-v4.1-flash` with high reasoning, through the project's Pi AI provider. The
[labels](labels.mjs) were committed before the run (`f3514e7`): 12 requests, each under both synthetic
grants. A reader must abstain on implementation requests. Neither caller ID nor label goes to the model.
The paired default and observed claims must match on every trial. No runtime or live worker is involved.

With provider authentication configured (`OPENCODE_API_KEY` via the normal provider environment), use
a private directory. The explicit flag and environment opt-in are both required. Do not commit the report.

```sh
umask 077
dir=$(mktemp -d)
MANOLO_SHADOW_EVAL=1 node pilots/shadow/live.mjs --live > "$dir/report.json"
MANOLO_SHADOW_REPORT_FILE="$dir/report.json" MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" \
  node --test test/shadow-evidence.test.mjs
```

The runner exits 2 on setup failure, any failed trial or unknown cost. A completed run can still produce
a report with failures. The [owner-only inspection test](../../docs/prompt-evidence.md#inspect-a-shadow-pilot-snapshot-105)
exercises the built Inbox reader on the redacted snapshot, not a production execution. Never use these
observations to label real Task traces.

### Measured result and decision

| Caller | Default correct | Hypothetical correct | Correct / answered | Abstained | Failed | Median / max ms | Input / output tokens | Catalog USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| author | 4/12 | 12/12 | 8/8 | 4 | 0 | 1883 / 2449 | 1298 / 670 | 0.0005967 |
| reader | 8/12 | 12/12 | 4/4 | 8 | 0 | 2032 / 4375 | 1274 / 998 | 0.0007899 |

These are all 24 trials after correcting the transport. An initial run without the provider's required
session ID failed for **12/12 per caller** (all default fallbacks, no usable usage; cost unknown, not zero).
Median and maximum above cover the corrected run only. Default routing makes no suggestion call.
The incremental estimate uses Pi's catalog at USD 0.15 / 0.60 per million input / output tokens, no
cache reads or writes reported, not an OpenCode subscription invoice. No price is inferred for
transport diagnostics. Latency measures the observer, not the already acknowledged work.

**No-go for routing.** Twelve distinct prompts are too few to establish real-world lift. They do not
measure changing catalogs or competing plausible Blueprints, and the extra seconds would be costly on
the critical path. Keep deterministic defaults. Any consumer requires separate review of real grants,
consent, latency, failures, spend and independently labeled representative requests.
