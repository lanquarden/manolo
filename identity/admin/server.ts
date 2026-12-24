import { callerKeyOf, defineFacet } from '@earendil-works/pi-roam/v1';
import { Http, OwnerAccess, People } from '@earendil-works/pi-roam/v1/server';
import { SignInFlow } from '@earendil-works/pi-roam/v1/server/sign-in';

// The supervisor supplies a fresh loopback capability on each boot. The gateway
// key, Google subject and other homes' identifiers never enter this process.
export default defineFacet((_host, facet) => {
  const key = process.env.MANOLO_ADMIN_LOOPBACK;
  const subject = process.env.MANOLO_ADMIN_BINDING;
  let enrolling = false;
  facet.contribute(Http, { routes: {
    'GET /__manolo/health/manolo.admin': { public: true, handler: async () => ({ kind: 'json', value: { ok: true } }) },
    'POST /__manolo/co-owner': { public: true, handler: async (req, ctx) => {
      const denied = { kind: 'json', status: 403, value: { ok: false } } as const;
      if (!key || !subject || req.headers.get('x-manolo-loopback') !== key || enrolling) return denied;
      const identity = { provider: 'manolo-admin', subject };
      const people = await ctx.get(People, {});
      const flow = await ctx.get(SignInFlow, {});
      const person = await flow.personOf(identity, ctx);
      if (!person) {
        // First visit creates a roleless person, NOT a sign-in or a grant.
        // A current owner must verify the ID and promote it in Pi's People UI.
        if (enrolling) return denied;
        enrolling = true;
        try {
          if (!await flow.personOf(identity, ctx)) {
            const id = await people.createPerson({ name: `Manolo admin ${subject.slice(0, 12)}`, madeBy: { kind: 'manual' } }, ctx);
            await flow.identify({ ...identity, person: id }, ctx);
          }
        } finally { enrolling = false; }
        return denied;
      }
      if ((await people.owner({}, ctx)).person === person) return denied;
      const callerKey = callerKeyOf({ kind: 'person', person });
      const access = await ctx.get(OwnerAccess, { callerKey });
      if (!access.owner.value) return denied;
      const result = await flow.complete({ ...identity, name: 'Manolo admin', makes: 'none',
        kind: 'browser', label: 'Manolo administration' }, ctx);
      if (result.kind !== 'signed-in' || result.person !== person || !access.owner.value) return denied;
      return { kind: 'json', headers: { 'cache-control': 'no-store' }, value: { token: result.issued.token } };
    } },
  } });
});
