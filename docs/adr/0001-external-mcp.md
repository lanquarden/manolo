# External MCP access is a server-side grant

Use a policy gateway with one network-isolated listener per grant and a fixed catalog of operations, not a direct remote MCP with home-specific tool switches. A home can issue arbitrary HTTP requests. Hiding tools does not restrict calls, and a read tool can still address private resources. A general router that holds all providers' authority would also give one process an unnecessarily large blast radius.

## Household calendars

The shared calendar is the only write target. Use independent grants for each personal calendar: provider access is not permission to disclose it to the household. Verify each owner's consent, binding and sharing level before enabling even busy times. Missing permission disables that resource, not the whole catalog. No group messaging or identity inference is implied.

- Return bounded busy intervals or, only with a verified event grant and structured visibility metadata, shared titles and times. Hide private and confidential content. Never forward provider IDs, descriptions, participants, links, raw errors or authorization prompts. Do not copy personal details to family events.
- Offer separate create, edit and delete operations for ordinary individual shared events only. No caller-supplied calendar, invitations, notification options, recurring series, moves, RSVP or ACL changes. Use opaque event references, recheck ownership and eligibility, and condition mutations on the exact event version. Deletion additionally requires independent, single-use human confirmation bound to that event and version. A model-provided confirmation flag is not approval.
- A backend that only returns interpolated text cannot establish visibility or safe mutation targets. Withhold unsupported tools from both discovery and invocation. A safe create-only capability needs a fixed calendar, strict fields, no guests, suppressed updates and no automatic retry after uncertain results. Verify the provider and all denial paths before activation. Staged policy is not a live grant.

Use stock Pi Roam's machine `mcp.json` with an HTTP URL only. Requests leave from the worker machine; changing machines must lose access. The destination's enforced same-namespace NetworkPolicy identifies the workload by operator-controlled pod labels, not headers, arguments or the URL. This assumes trusted namespace administrators, nodes and CNI, no agent pod creation or relabelling rights, and no alternate proxy path. Every process in the admitted pod has this grant. If those assumptions fail, stop; use a separately authenticated workload boundary before widening access.

## Add a backend

1. Inventory existing consumers, resource sharing, authorization scope and routes. Keep OAuth, renewal, account state and provider secrets on a separately isolated backend. Do not share a multi-provider token or point a home directly at it.
2. Define a small catalog of typed operations. Implement both listing and invocation from that catalog; pin upstream methods, identity and resource bindings in operator configuration. Reject unknown methods, operations, fields, selectors and redirects. Project validated results; fail closed on missing grants, provider challenges, partial results or protocol drift.
3. Give each distinct grant its own isolated deployment and Service. Restrict both directions before connecting the backend. Check all additive policies and alternate routes. Keep existing consumers independent; no caller-selected targets. A larger catalog may share code, not unrestricted network access.
4. Test with disposable data and the pinned Pi client. Verify discovery, calls, spoofed identity, raw backend denial, other homes, unauthorized resources, secret mounts and existing consumers on the deployed path. Revoke backend ingress first, terminate the listener, remove client configuration and restore the previous policy. Do not revoke a shared provider token as a routine rollback.

Deployment-specific policy, tests and bindings belong in private GitOps. This decision does not enable any home or require a shared runtime release.
