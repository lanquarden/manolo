# Blueprint suggestion shadow evaluation (#105)

**No-go for a consumer.** The [#97 coordination benchmark](../board/README.md#coordination-benchmark)
measured deterministic coordination first. Here the only question is which Blueprint might fit a new
unpinned Task. The replies, labels and caller grants are synthetic. This measures the host contract,
not model quality, production latency, money saved or a reason to route differently.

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

Before any consumer, require separate review, authorized catalog and consent checks at the real
boundary, redacted authorized #104 evidence, and fresh labeled per-caller trials demonstrating
improvement over default with acceptable failures, latency and actual spend.
