# I1 disposable kind trial — partial evidence

`trial.mjs` contains the prerequisites and rerun command. The run used one rootless Podman kind node, local-path RWO claims, Node 26.15.1 and stock Pi Roam 1.11.0. No live accounts or exposed routes. The offline pilot image ID was `sha256:e40d54d6e51f4b954a58b68f63730aed057e2076f0f2912e527425a9f02e2cef`; the trial overlaid these immutable ConfigMaps (SHA-256 of `JSON.stringify(data)` in Kubernetes key order):

| ConfigMap | SHA-256 |
| --- | --- |
| proxy (includes passwd shim) | `328be114aa0b282a07d9d2bf96fb684fd9dc0c2721d66a034cfba21abdb74f14` |
| service | `cbb0f386f444c7902a3611ca5e32877dec1c542a7a132a73b6652eb81a511270` |
| home | `9175519c548759fbbe052eacd309528f226c4fe6fb1b67547ff4d5a670e3657b` |
| household | `925234612af7d81e994e27dc09c0a9d582f0619904953f24c5bd25bb676cfad4` |

Each home ran as UID 10001, with a separate service account, no mounted API token, a private volume and one synthetic household grant. Stock refused a world-writable projected plugin root. An init container staged `manolo-home` and `household` under a private directory mounted read-only. The probe checked manifest write denial, not whether an owner can enable other plugins.

Both owners signed in through their loopback proxies and negotiated authenticated `/chord` WebSockets. Both peer IPs refused TCP on 8080 and 8799. This proves listener isolation, not NetworkPolicy or egress control. The household ClusterIP rejected anonymous list reads; both grants read one shared item and a pending scheduling request. These are HTTP probes, not browser plugin interactions.

After Alice's replacement on the same claim, then separate cold copies of household and Alice to fresh claims, both stock owner IDs matched their original local markers. Neither home saw the other's marker. Bob reused his original client session. Storage rollback means reattaching Alice's old claim, not downgrading an image.

**Not an adoption pass.** No active model work, non-owner permission matrix, member removal, memory isolation, stale cursor reconciliation, revocation replay or external action recovery was tested. Never use this copy procedure with concurrent writes or changing grants. Cluster and node administrators can access secrets, workloads, bootstrap output and all stored data.
