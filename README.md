# Manolo

Manolo's primary deployment target is a fresh, private **stock Infinitary**
home on Kubernetes. Use the native app to control the home, work with tasks
and cards, and approve actions. Use a separate trusted native workstation for
work that needs its projects and tools. The [deployment runbook](docs/deployment.md)
describes the target and what to verify before calling the cutover complete.

The former Pi Durable relay, workers, web workspace, and Helm chart remain in
this repo as legacy reference. They are not part of the stock deployment.

## Try Manolo on Roam

The [Roam candidate](docs/roam-results.md) runs independently of the legacy
stack. On Linux x64 with bubblewrap, the repository's mise tools and OpenSSH:

```sh
mise exec -- npm --prefix roam ci --ignore-scripts
mise exec -- npm run roam -- family engineering
```

For hands-on shopping and scheduling, run `mise exec -- npm --prefix roam run demo`
on Wayland with system Chromium. Open **Household** in both windows. The homes,
calendars and booking destination are disposable. No model or account is required.

## Try the legacy demo offline

```sh
mise install
mise exec -- npm ci
mise exec -- npm --prefix web ci
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run build
mise exec -- npm run demo
```

Open the printed URL and sign in with `owner` / `owner`. These credentials are
for the loopback-only demo. No API key or messaging account is needed. See the
[local guide](docs/local-development.md) for the canary account and tests.

See the [documentation index](docs/README.md) for the stock deployment and
legacy reference.
