import {
  allow,
  callerKeyOf,
  constant,
  deny,
  forbidden,
  type PersonId,
  type SessionId,
  type ThingId,
} from '@earendil-works/pi-roam/v1';
import { admitOwner, OwnerAccess, ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { snapshot } from './protocol.mjs';
import { signedOwner, StatusAgent, StatusOwner } from './broker.ts';
import { enabled, site } from './broker-site.ts';
import { protect } from './coordination-store.ts';
import { endpoint } from './coordination-server.ts';
import { Queue } from './queue-contract.ts';
import { noticePrefix } from './trace-links.ts';
import type { PluginHost, Root } from './root.ts';

type Peer = {
  binding: {
    owner: PersonId;
    grid: ThingId;
    project: string;
    session: SessionId;
    main: string;
    home: string;
    generation: string;
    accountRef: string;
  };
  agent: (frame: object) => Promise<{ status: string; id?: string }>;
  owner: (frame: object) => Promise<{ status: string; review?: string }>;
};
function requireThat(ok: unknown): asserts ok {
  if (!ok) throw forbidden('Status unavailable');
}
const uuid = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

async function verify(root: Root, peer: Peer, revoking = false) {
  const b = peer.binding;
  const access = await root.get(OwnerAccess, { callerKey: callerKeyOf({ kind: 'person', person: b.owner }) });
  if (!revoking) {
    const queue = await root.get(Queue, { session: b.session });
    const { main, inputs } = await queue.context({}, root);
    requireThat(main === ROOT_MAIN && b.main === main && !inputs.some((i) => i.startsWith(noticePrefix)));
    const { place } = await endpoint(b.owner, b.grid, b.session, root);
    requireThat(place === b.project);
  }
  requireThat(
    !root.abortSignal?.aborted && access.state.value.kind === 'live' && access.owner.value && site() === peer,
  );
}

export function serveStatus(host: PluginHost) {
  if (!enabled) {
    // Explicit refusal: a hold on an unserved contract can wait indefinitely.
    const disabled = () => constant(deny('Status disabled'));
    host.serve(
      StatusAgent,
      () => {
        throw forbidden('Disabled');
      },
      { admit: disabled },
    );
    host.serve(
      StatusOwner,
      () => {
        throw forbidden('Disabled');
      },
      { admit: disabled },
    );
    return;
  }
  host.serve(
    StatusAgent,
    (_, principal, { session }, self) => {
      const runtime = self.registry(ServerRuntime);
      function send(frame: object, ctx: Root) {
        const peer: Peer | undefined = site();
        requireThat(
          peer &&
            principal.kind === 'worker' &&
            principal.session === session &&
            ctx.principal?.kind === 'worker' &&
            ctx.principal.session === session &&
            peer.binding.session === session,
        );
        return runtime.value.host.root(async (root) => {
          await verify(root, peer);
          // A concurrent channel reservation must either precede this final
          // eligibility check or wait for the broker exchange to finish.
          return protect(root, [session], () => peer.agent(frame));
        }, ctx);
      }
      return {
        request: async (args, ctx) => {
          requireThat(!Object.keys(args).length);
          const answer = await send({ type: 'request' }, ctx);
          requireThat(answer.status === 'pending' && uuid(answer.id));
          return { id: answer.id };
        },
        execute: async ({ id }, ctx) => {
          requireThat(uuid(id));
          const { status } = await send({ type: 'execute', id }, ctx);
          requireThat(status === 'ok' || status === 'failed' || status === 'denied' || status === 'unknown');
          return { status };
        },
      };
    },
    {
      admit: (_, p) =>
        constant(p.kind === 'worker' ? allow({ session: p.session }) : deny('Session workers only')),
    },
  );
  host.serve(
    StatusOwner,
    (_, principal, _admitted, self) => {
      const runtime = self.registry(ServerRuntime);
      function asOwner<T>(ctx: Root, run: (peer: Peer) => Promise<T>, revoke = false) {
        const peer: Peer | undefined = site();
        requireThat(peer && signedOwner(peer.binding.owner, principal, ctx.principal));
        return runtime.value.host.root(async (root) => {
          await verify(root, peer, revoke);
          return revoke ? run(peer) : protect(root, [peer.binding.session], () => run(peer));
        }, ctx);
      }
      return {
        review: ({ revokeOnly }, ctx) =>
          asOwner(
            ctx,
            async (peer) => {
              const { status, review } = await peer.owner({ type: revokeOnly ? 'inspect' : 'review' });
              requireThat(
                (status === 'reviewed' ||
                  status === 'approved' ||
                  status === 'intent' ||
                  status === 'inspect') &&
                  review,
              );
              const { id, expires } = JSON.parse(review);
              requireThat(
                uuid(id) &&
                  Number.isSafeInteger(expires) &&
                  expires > Date.now() &&
                  review === snapshot(peer.binding, id, expires),
              );
              return { review, status };
            },
            revokeOnly,
          ),
        decide: ({ review, decision }, ctx) =>
          asOwner(
            ctx,
            async (peer) => {
              const { status } = await peer.owner({ type: decision, review });
              requireThat(
                status === 'unknown' ||
                  (decision === 'revoke' && status === 'too-late') ||
                  status === (decision === 'intent' ? 'intent' : 'revoked'),
              );
              return { status };
            },
            decision === 'revoke',
          ),
      };
    },
    { admit: admitOwner },
  );
}
