import {
  type PiRoamPrincipal,
  bool,
  method,
  obj,
  oneOf,
  Server,
  SessionId,
  str,
} from '@earendil-works/pi-roam/v1';
import { kurowirePlugin } from './plugin.ts';

export const Ticket = obj({ id: str({ min: 36, max: 36 }) });
export const Result = obj({ status: oneOf('ok', 'failed', 'denied', 'unknown') });
export const StatusAgent = kurowirePlugin.remote('status-agent', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({ session: SessionId }),
  methods: { request: method(obj({}), Ticket), execute: method(Ticket, Result) },
});
export const StatusOwner = kurowirePlugin.remote('status-owner', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    review: method(
      obj({ revokeOnly: bool() }),
      obj({ review: str(), status: oneOf('reviewed', 'approved', 'inspect', 'intent') }),
    ),
    decide: method(
      obj({ review: str({ min: 1, max: 2048 }), decision: oneOf('intent', 'revoke') }),
      obj({ status: oneOf('intent', 'revoked', 'too-late', 'unknown') }),
    ),
  },
});

// admitOwner enforces live ownership; it does not itself require a sign-in.
export function signedOwner(owner: string, principal: PiRoamPrincipal, caller?: PiRoamPrincipal) {
  return (
    principal.kind === 'person' &&
    caller?.kind === 'person' &&
    !!caller.signIn &&
    principal.person === caller.person &&
    principal.person === owner
  );
}
