# External MCP access is a server-side grant

Use a policy gateway with one network-isolated listener per grant and a fixed catalog of operations, not a direct remote MCP with home-specific tool switches. A home can issue arbitrary HTTP requests. Hiding tools does not restrict calls, and a read tool can still address private resources. A general router that holds all providers' authority would also give one process an unnecessarily large blast radius.

## Household availability

The first listener exposes only `household_availability({date})`: busy intervals for a single verified shared calendar, one UTC date within the next fourteen calendar days including today. Free time there does not establish that any individual is free. Do not infer attendance, identify people or disclose personal schedules. No event text, raw provider errors, consent links, IDs or provider credentials go to the home. This is not a group messaging grant.

Use stock Pi Roam's machine `mcp.json` with an HTTP URL only. Requests leave from the worker machine; changing machines must lose access. The destination's enforced same-namespace NetworkPolicy identifies the workload by operator-controlled pod labels, not headers, arguments or the URL. This assumes trusted namespace administrators, nodes and CNI, no agent pod creation or relabelling rights, and no alternate proxy path. Every process in the admitted pod has this grant. If those assumptions fail, stop; use a separately authenticated workload boundary before widening access.

## Add a backend

1. Inventory existing consumers, resource sharing, authorization scope and routes. Keep OAuth, renewal, account state and provider secrets on a separately isolated backend. Do not share a multi-provider token or point a home directly at it.
2. Define a small catalog of typed operations. Implement both listing and invocation from that catalog; pin upstream methods, identity and resource bindings in operator configuration. Reject unknown methods, operations, fields, selectors and redirects. Project validated results; fail closed on missing grants, provider challenges, partial results or protocol drift.
3. Give each distinct grant its own isolated deployment and Service. Restrict both directions before connecting the backend. Check all additive policies and alternate routes. Keep existing consumers independent; no caller-selected targets. A larger catalog may share code, not unrestricted network access.
4. Test with disposable data and the pinned Pi client. Verify discovery, calls, spoofed identity, raw backend denial, other homes, unauthorized resources, secret mounts and existing consumers on the deployed path. Revoke backend ingress first, terminate the listener, remove client configuration and restore the previous policy. Do not revoke a shared provider token as a routine rollback.

Deployment-specific policy, tests and bindings belong in private GitOps. This decision does not enable any home or require a shared runtime release.
