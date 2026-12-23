# Manolo

One private [Pi Roam](https://pi.dev/roam) installation per person. Open **manolo.lanquarden.com**, sign in with Google and get your own assistant. No user picker, shared Roam administrator or second pairing step.

**Deployment status:** this is the target experience. The Kubernetes release for `ai` is staged, not live. It uses fresh storage. The retired implementations remain in [Git history](https://github.com/lanquarden/manolo/tree/a944e72).

## Try it locally

On Linux x86-64, install [mise](https://mise.jdx.dev/), then run:

```sh
mise install
mise exec -- npm ci --ignore-scripts
mise exec -- npm run check
```

For the offline two-person shopping and scheduling demo, run `mise exec -- npm run demo`. It uses disposable homes, no Google accounts or real bookings. See the [local prerequisites and trials](docs/roam-results.md) and [documentation index](docs/README.md).
