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

export const action = { operation: 'check-status', destination: 'https://status.invalid/v1/health' };
export const Ticket = obj({ id: str({ min: 36, max: 36 }) });
export const Result = obj({ status: oneOf('ok', 'failed', 'denied') });
export const StatusAgent = kurowirePlugin.remote('synthetic-agent', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({ session: SessionId }),
  methods: { request: method(obj({}), Ticket), execute: method(Ticket, Result) },
});
export const StatusOwner = kurowirePlugin.remote('synthetic-owner', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    review: method(
      obj({ revokeOnly: bool() }),
      obj({ review: str(), status: oneOf('reviewed', 'approved', 'inspect') }),
    ),
    decide: method(obj({ review: str({ min: 1, max: 2048 }), decision: oneOf('approve', 'revoke') })),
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
