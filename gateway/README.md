# Gateway

Start `node gateway/server.mjs` with Node 26. It listens on `0.0.0.0:8080`; only `GET /healthz` is public. Supply `MANOLO_ORIGIN=https://manolo.lanquarden.com`, `GOOGLE_CLIENT_ID` and secret `MANOLO_HOMES` (JSON array, same shape as below). Each Google `sub`, HTTP upstream origin and high-entropy printable ASCII key (32+ characters) must be unique. Use one private home per owner. Keep both proxy hops private. Envoy must strip client identity headers and overwrite the ID token, enforce TLS, preserve Host, support upgrades, handle `/oauth2/logout`, and never log credentials (including WS subprotocols). Only Google RS256 keys from Google's HTTPS JWKS are used in production.

## Offline seam

For offline integration tests import `{ createGateway }` from `./server.mjs`. It returns an unbound Node HTTP server synchronously:

```js
const server = createGateway({ origin: 'https://manolo.lanquarden.com', clientId: 'test', homes: [{subject:'1234', upstream:'http://127.0.0.1:9999', secret:'a'.repeat(32)}], jwks: createLocalJWKSet({keys:[publicJwk]}) });
server.listen(0, '127.0.0.1');
```

Use a local HTTPS reverse proxy preserving Host and Origin and setting `x-envoy-oidc-id-token` on **every request and WS handshake**. Sign RS256 with iss `https://accounts.google.com`, aud `test`, sub `1234`, `email_verified: true`, and future exp. Navigate to `/`. `server.revoke(subject)` closes active sockets and denies further requests for that subject until restart.

Run `node_modules/node-linux-x64/bin/node --test gateway/server.test.mjs` from the repository root. No live credentials or JWKS downloads.

## Browser contract (Roam 1.11)

- A first navigation returns a no-store bootstrap page. Its same-origin POST alone calls the home’s private `/__manolo/session`. The native owner token goes to Roam's `pi.sign-in` in local storage, never the URL. A Secure HttpOnly host-only session cookie authenticates a binding to the subject, home and token; it contains neither the token nor the Google identity. Ordinary reloads reuse the sign-in. `/` opens `/?app=pi.coding.app`, Roam’s start screen. This does not provision a model provider.
- The gateway adds a guard to the stock page's first nonce-bearing head script. Recheck that markup, the storage keys, `/chord` protocols and sign-out contract on upgrades. Only the matching native bearer and WS credential can pass. Google identity is verified afresh on every request. Open links end at ID-token expiry or on observed cookie/subject mismatch, native disconnect, sign-out or local `revoke`. A live page rechecks its binding on focus and every 30 seconds. There is no Google revocation feed: a stolen valid JWT can remain usable until expiry. Remove a subject from configuration and restart **all replicas** to withdraw access durably.
- Use Roam's **Sign out** to end the native session; the gateway expires its binding and sends Roam to `/__manolo/logout`, which clears session and local storage before navigating to Envoy's `/oauth2/logout`. A user still authorized by Google can sign in again. Switching subjects clears browser storage before starting the new home; it does not delete old native sign-in records in the other home.
- Service worker requests and `/sw.js` are blocked; offline startup is intentionally disabled. Use a fresh HTTPS origin/profile without previously registered workers. One origin is **not** a browser security boundary between mutually untrusted owners: already-running scripts, extensions, browser history and downloaded files cannot be isolated by the gateway. Use separate browser profiles on shared devices, especially with user-installed plugins. Do not mix identities in tabs of the same profile.

## Optional administration

`MANOLO_ADMIN_SUBJECT` enables the [family overview](../docs/deployment.md#family-overview) for one exact enrolled subject. `homes[].adminId` opts a destination into the [separate co-owner launch](../docs/deployment.md#optional-co-owner-launch) flow. Both require private provisioning. Do not expose home Services, parent-domain cookies or raw owner sign-ins.
