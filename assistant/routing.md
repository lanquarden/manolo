# How the coordinator suggests a route

Manolo keeps short questions and follow-ups in the main conversation. For separate work, it can propose one card with a goal, a suggested model and, if requested, a schedule. Neither the classification nor the proposal starts any work. The owner reviews the proposal in the app; choosing a model never grants authority or overrides what the owner explicitly requested.

## Decision versus execution

Like [Infinitary’s decision models](https://github.com/lanquarden/infinitary-apps/blob/main/docs/decision-models.md), this is a bounded question to a separate classifier, not an intelligence tier or a model that can do the work. When explicitly permitted by the owner, the coordinator can give the installed `manolo__decisions__classify` worker tool a short non-sensitive summary of the whole request. No transcript, files, secrets, third-party messages, model IDs or account details go into the question. The tool uses its own existing provider access checks; this coordinator path does not open a second proxy route or read credentials. The separate owner-enabled server path below has its own check. It can be absent, fail or abstain; the coordinator should not retry it.

The two closed questions ask whether this is `chat`, `task` or `unclear`, and whether the reasoning effort is `quick`, `standard`, `deep` or `unclear`. The assistant validates the installed tool's decoded choice objects, including the complete label set, finite probabilities in [0,1] and per-question confidence. Below 0.6 is treated as an abstention. Confidence never becomes authorization and is not included in the routing result. This checks the shape of the supplied answer, not its provenance: the worker's route tool is advisory and does not attest that Jev was called.

## Model policy

| Answer | Suggestion |
| --- | --- |
| Chat | Reply in the existing conversation, with its current model. |
| Quick or standard task | GPT‑6.2 Sol, medium. |
| Deep task | GPT‑6.3 Astra, medium. |
| Unclear, missing, refused or malformed answer | Ask what the owner wants instead of dispatching. |
| Recognized task but unclear effort or no unique matching provider | Keep the task classification; leave the model blank for automatic resolution in the destination project, with optional override. |

Only an exact model ID present in the session’s configured options can be suggested. Two different providers for that ID are ambiguous. The classifier does not substitute other models. The separate [local plan resolver](plan-stage.md) shows the actual offered model before approval. The model list from the coordinator is a suggestion input, not a permission claim. Review the project and revalidate the exact pair through Roam for the target before submitting. If the owner already gave a route and model, skip the classifier and respect that exact choice. The scheduler does not take instructions or execution authority from a model answer.

Run `mise exec -- node --test assistant/routing.spec.mjs` for offline tests of the route policy and literal tool example with a stub classifier. No model or live home is contacted by the tests.

## Owner-enabled Today planning

[Configuration, demo and rollback](plan-stage.md) apply to this path only. The signed-in owner remote checks private session creation, excludes the coordinator and shared parents, reads fixed project defaults and signed-in models offered to new agents, and checks machine Use and new-agent Work. One candidate represents a project, its fixed machine and an available model. The selection phase allows up to 12 projects and 24 candidates, with 25 seconds for discovery. Ambiguous descriptions require correction rather than guessing.

The machine probe requires a canonical POSIX folder and Git. It checks the root, HEAD, status and a fixed set of tracked top-level project markers. No source contents, untracked names, chat or attachment bytes are classifier inputs. Unsupported filters/includes, nested roots, and missing machine access exclude a route. Ordinary non-repository folders cannot use isolation. Status is a dirty flag, not a file snapshot; submodule working edits are not inspected. A local planner uses these facts to choose checks and steps, not an unrestricted agent or a source-level investigation. Approval checks the route and repository again. Checkout and native task creation happen only after a fresh claim.

The server checks the signed-in person's Read grant on the live admin-kept `manolo-model-proxy` provider, reads the mounted API key and sends one bounded request to the existing home decisions endpoint (10 seconds, 32 KiB each way, no redirects or retries). Jev receives allowlisted task categories, owner policy text and candidate descriptions including Git state. Keep policy text non-sensitive; pattern checks cannot identify every secret. Descriptions are data. Only a validated candidate index and isolation decision survive. The model cannot supply paths, instructions, approval or credentials. A missing proxy, ambiguous result or low confidence does not grant fallback authority. Local decision tests use a stub transport, not production credentials.
