# One Manolo per person

The unit of privacy is an **installation**, not a workspace in a shared server. A Roam owner can administer users, tools and the machine in their installation. Giving every user that role on one server would make them administrators of one another's assistants.

```text
browser → https://manolo.lanquarden.com
        → internal Envoy Gateway: Google OIDC
        → manolo-gateway (ai): verify Google subject, select one upstream
          ├─ manolo-a: private proxy → loopback Pi Roam → A's PVC
          └─ manolo-b: private proxy → loopback Pi Roam → B's PVC
```

This is the [release design](deployment.md), not a claim about a running cluster. The [trial journeys](roam-results.md) test additional features separately.

## From Google to a Roam session

1. Envoy runs Google sign-in. On **every** HTTP request and WebSocket upgrade the [gateway](../gateway/server.mjs) verifies the ID token against Google signing keys, issuer, client ID, expiry and verified-email claim. Only a configured subject can proceed. There is no default home, email-based fallback, user selector or self-registration.
2. A fresh browser bootstraps through a same-origin POST. The gateway contacts only the assigned Service, authenticating with that home's key. The [home process](../runtime/home.mjs) privately requests and redeems a single-use native owner link on loopback. The browser receives a native sign-in, never the owner link, Google ID token from the gateway, or home key. No patched Roam distribution or second login is needed.
3. Stock Roam stores a sign-in at the browser origin. A secure HttpOnly cookie binds it to the Google subject and home. The gateway verifies that binding on bearer requests and the Chord WebSocket handshake. The [browser guard](../gateway/browser.mjs) runs before the pinned Roam page starts. Changing accounts replaces stale state. Sign-out ends the native session and directs the browser to the OIDC logout endpoint. An open socket is bounded by the ID token expiry.
4. The [private proxy](../ops/proxy.mjs) checks the home key and normalizes public origins for Roam's loopback listener. Only health probes bypass the key in the home runtime. The standalone proxy used by offline trials cannot mint sessions and must never be exposed.

The gateway is trusted across all homes. The home key is a credential, not an identifier. A bad operator mapping can grant the wrong person ownership: use a **new ID, key and PVC** for a new person. Never repurpose one user's home for another.

## What full access means

Each allowlisted person owns their own Roam installation, including its projects, machine access, plugins and provider settings. A new home opens the stock session composer. The owner must connect a model provider before a real answer is possible. No common provider key or workstation credential is bundled. Owner access does not confer Kubernetes, repository, merge, spending or deployment authority outside the home.

The personal pod and its writable volume are one trust domain. Treat anyone with shell or server-plugin access there as able to read that home's data. Kubernetes administrators can read mounted secrets and volumes. NetworkPolicy enforcement and service-account isolation matter even on an internal network. Internal HTTP assumes a trusted cluster network.

**One hostname is one browser security origin.** The session binding prevents treating one person's sign-in as another's. It does not sandbox arbitrary code served by a home on the same origin. Use separate browser profiles on shared devices, sign out before switching users and install only trusted plugins. Mutually untrusted tenants need separate origins. Re-run the [two-home browser test](../test/entrypoint.test.mjs) on every Roam upgrade: the gateway depends on the pinned page bootstrap, sign-in protocol and socket format.

## Extensions are separate from sign-in

The gateway and home runtime have independent images. An optional [signed capability updater](capabilities.md) runs alongside stock Roam in the home supervisor. It pulls only for that home, uses stock live apply and keeps its recovery journal on the private PVC.

Stock Roam owns sessions, tools and transcripts. The [Home plugin](../home/interface.md) experiments with task checkpoints, not browser authentication. The [Household service](../household/interface.md) experiments with explicit sharing between installations, not a common filesystem or a shared administrator. Neither the synthetic household nor its booking adapter is installed by the chart. See [remaining work](roam-plan.md) before enabling real side effects.

## Optional administration boundary

The normal hostname never selects another person's installation. The [admin overview and optional launcher](deployment.md#family-overview) check the verified subject against one enrolled administrator. For configured secondary origins only, the gateway checks the exact Host, Google subject, expected Origin and destination roster on HTTP and WebSocket requests. Cookie and token bindings include a separate admin namespace, host and per-target actor binding. A home or administrator revocation closes associated gateway sockets. Browser metadata is display-only.

The keyed home proxy has a distinct admin bootstrap. A random per-boot loopback header protects the opt-in [sign-in bridge](../identity/admin/server.ts) inside the same home trust domain. It maps the operator-pinned identity to a separate native person with stock `SignInFlow`, checks live `OwnerAccess` and excludes the machine owner. It never grants a role. No Google token, cross-home key or owner link goes through the launch URL. Each home still controls its own native authorization. As with all native owners, after enrollment this is **not** a privacy boundary against the additional owner.
