import { createHash } from 'node:crypto';

// The two privileged runtime actions and the digest each approval is bound to (design §4 "Approval", §7). It is one module
// because a digest is a contract between two processes: the relay mints the approval and the worker recomputes the digest
// from the request it is about to act on, so both have to derive exactly the same bytes. The digest names the action and
// the agent, so an approval for pairing one device cannot revoke another, pair a second, or be spent on another agent.

// The controller limit on what a companion may be asked to run. A name is what an operator recognises in a list.
export const RUNTIME_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const ENROL_ACTION = 'runtime.enrol';
export const REVOKE_ACTION = 'runtime.revoke';

const actionDigest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// A pairing approval covers the pairing material the worker has *recorded as a claim*, which the owner is shown as a name
// and a key fingerprint before it is signed; a revocation's covers the device id. The digest is derived here so the relay
// and the worker cannot disagree about what was approved.
export const enrolDigest = ({ agent, code, name, key }) => actionDigest(['manolo.runtime.enrol', agent, code, name, key]);
export const revokeDigest = ({ agent, id }) => actionDigest(['manolo.runtime.revoke', agent, id]);
