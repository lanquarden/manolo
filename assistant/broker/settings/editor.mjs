import { randomUUID } from 'node:crypto';

// One disposable broker-side editor per home. Never send provider IDs or the
// actual policy review object across the RPC boundary.
export function editor(owner, authorize, now = () => performance.now()) {
  let pending;
  function check(ok) {
    if (!ok) throw Error('unavailable');
  }
  function identify(actor) {
    check(actor?.person && actor.signIn && authorize(actor) === true);
  }
  function list(actor) {
    identify(actor);
    const { revision, choices } = owner.targets();
    return { revision, choices: choices.map(({ id, ref, name, policy, source }) => ({
      ref, name, policy, source, item: id !== null,
    })) };
  }
  function preview(actor, { revision, ref, policy }) {
    identify(actor);
    const current = owner.targets();
    const target = current.choices.find(row => row.ref === ref);
    check(target && revision === current.revision);
    const review = owner.preview(target.vault, target.id, policy);
    check(review.revision === revision);
    const ticket = randomUUID();
    pending = { ticket, review, person: actor.person, signIn: actor.signIn, expires: now() + 30000 };
    return { ticket, before: review.before, after: review.after, affected: review.affected };
  }
  function commit(actor, { ticket }) {
    const edit = pending;
    check(edit && edit.ticket === ticket && edit.person === actor?.person && edit.signIn === actor.signIn);
    pending = undefined;
    identify(actor);
    return owner.apply(edit.review, () => {
      identify(actor);
      check(now() < edit.expires);
    });
  }
  return { list, preview, commit };
}
