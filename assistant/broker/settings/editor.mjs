import { randomUUID } from 'node:crypto';

// One disposable broker-side editor per home. Never send provider IDs or the
// actual policy review object across the RPC boundary.
export function editor(owner, authorize, now = () => performance.now()) {
  let pending;
  function check(ok) {
    if (!ok) throw Error('unavailable');
  }
  let highest = 0;
  function identify(actor, live, expected) {
    check(actor?.person && actor.signIn && live() === true);
    const generation = authorize(actor);
    check(Number.isSafeInteger(generation) && generation > 0 && generation >= highest);
    highest = generation;
    check(expected === undefined || generation === expected);
    return generation;
  }
  async function list(actor, _args, live = () => true) {
    const generation = identify(actor, live);
    const { revision, choices } = await owner.targets();
    identify(actor, live, generation);
    return { revision, choices: choices.map(({ id, ref, name, policy, source }) => ({
      ref, name, policy, source, item: id !== null,
    })) };
  }
  async function preview(actor, { revision, ref, policy }, live = () => true) {
    const generation = identify(actor, live);
    const current = await owner.targets();
    identify(actor, live, generation);
    const target = current.choices.find(row => row.ref === ref);
    check(target && revision === current.revision);
    const review = await owner.preview(target.vault, target.id, policy);
    identify(actor, live, generation);
    check(review.revision === revision);
    const ticket = randomUUID();
    pending = { ticket, review, generation, person: actor.person, signIn: actor.signIn, expires: now() + 30000 };
    return { ticket, before: review.before, after: review.after, affected: review.affected };
  }
  async function commit(actor, { ticket }, live = () => true) {
    const edit = pending;
    check(edit && edit.ticket === ticket && edit.person === actor?.person && edit.signIn === actor.signIn);
    pending = undefined;
    identify(actor, live, edit.generation);
    return owner.apply(edit.review, () => {
      identify(actor, live, edit.generation);
      check(now() < edit.expires);
    });
  }
  return { list, preview, commit };
}
