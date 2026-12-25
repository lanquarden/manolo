# How the coordinator suggests a route

Manolo keeps short questions and follow-ups in the main conversation. For separate work, it can propose one card with a goal, a suggested model and, if requested, a schedule. Neither the classification nor the proposal starts any work. The owner reviews the proposal in the app; choosing a model never grants authority or overrides what the owner explicitly requested.

## Decision versus execution

Like [Infinitary’s decision models](https://github.com/lanquarden/infinitary-apps/blob/main/docs/decision-models.md), this is a bounded question to a separate classifier, not an intelligence tier or a model that can do the work. When explicitly permitted by the owner, the coordinator can give the installed `manolo__decisions__classify` worker tool a short non-sensitive summary of the whole request. No transcript, files, secrets, third-party messages, model IDs or account details go into the question. The tool uses its own existing provider access checks; the assistant does not open a second proxy route or read credentials. It can be absent, fail or abstain; the coordinator should not retry it.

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
