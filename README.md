# Manolo

Manolo is a self-hosted agent workspace. A relay handles sign-in and routes web
chat, Telegram, and optional Discord DMs. By default, each agent runs in its own
Pi Durable worker with separate storage, credentials, and tools. The opt-in
[Infinitary private text worker](docs/infinitary-worker.md) runs with a fresh
stock Linux home; use the native app for stock tasks and cards.

Use the web workspace to chat, follow tool activity, and track durable Tasks
that can pause for your input. You can try it locally without an API key or a
messaging account.

## Try it locally

```sh
mise install
mise exec -- npm ci
mise exec -- npm --prefix web ci
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run build
mise exec -- npm run demo
```

Open the printed URL and sign in with `owner` / `owner`. These credentials are
for the loopback-only demo. See the [local guide](docs/local-development.md)
for the canary account and tests.

## Documentation

- [Deploy on Kubernetes](docs/deployment.md) — stage and verify a canary.
- [Use the web workspace](docs/workspace.md) — chat, dashboard, and capabilities.
- [Connect Telegram or Discord](docs/messaging.md) — private routes and Telegram rooms.
- [Run Tasks](docs/tasks/README.md#use-tasks) — queue work, respond in the Inbox, and review results.
- [All documentation](docs/README.md) — worker tools, integrations, updates, and architecture.
