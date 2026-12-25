# Manolo

One private [Pi Roam](https://pi.dev/roam) installation per person. Open **manolo.lanquarden.com**, sign in with Google and get your own assistant. No user picker, shared Roam administrator or second pairing step.

**Deployment status:** the gateway and first home run in Kubernetes namespace `ai` on fresh storage. Browser access requires [Google subject enrollment](docs/deployment.md#operator-handoff). The retired implementations remain in [Git history](https://github.com/lanquarden/manolo/tree/a944e72).

## Try it locally

Check the [Linux prerequisites and temporary directory requirements](docs/roam-results.md#run-locally), install [mise](https://mise.jdx.dev/), then run:

```sh
mise install
mise exec -- npm ci --include=dev --ignore-scripts
mise exec -- npm run check
```

For the offline two-person shopping and scheduling demo, run `mise exec -- npm run demo`. It uses disposable homes, no Google accounts or real bookings. See the [local prerequisites and trials](docs/roam-results.md) and [documentation index](docs/README.md).
