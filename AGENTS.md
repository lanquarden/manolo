# Manolo

Manolo is stock Pi Roam with a private installation per person. Start at the [documentation index](docs/README.md). The [architecture](docs/roam-architecture.md) distinguishes the sign-in path from the offline feature trials.

- **Identity and routing:** preserve the Google subject → private home binding for HTTP and WebSockets. The person owns their own installation, not their neighbours' homes or the cluster. Treat URLs, browser storage and forwarded headers as untrusted. Never log sign-in links, session tokens or credentials.
- **Deployment:** read the [operator guide](docs/deployment.md) first. Leave live routes, PVCs, secrets, Flux and existing installations untouched unless explicitly authorized.
- **Trials:** use disposable identities and storage. No live model, workstation, bookings or GitHub writes. Approval is specific to the recorded action; a reply or shared view does not grant authority. Never replay a prompt because a worker disappeared.
- **Changes:** keep stock Roam pinned, prefer supported APIs, and include behaviour tests and the matching documentation in the same commit. Link new pages from the index or their owning guide.

Run `mise exec -- npm ci --ignore-scripts` followed by `mise exec -- npm run check`. The [trial guide](docs/roam-results.md) explains the narrower CI subset and separate infrastructure tests. Report the commands that ran, failures, and what was not verified. Never infer a live deployment from a render or local trial.
