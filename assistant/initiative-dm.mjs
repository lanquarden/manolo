// Offline integration seams. All callbacks trusted, home-local and required;
// the phase claim must be durable before invoking the gateway.
import { isDeepStrictEqual } from 'node:util';
import { check, validate } from '../test/initiative-routing/initiative.mjs';

// One capability per home. Expose only verifySettlement to the ledger. A
// receipt is available during the synchronous prefix of its own settlement,
// never across an await (including awaits inside the settlement callback).
export function settlementChannel({ peer, exchange }) {
  let witness;
  function verifySettlement(refs, phase, state, code) {
    const attempt = witness;
    if (
      !attempt ||
      state !== 'sent' ||
      phase !== attempt.phase ||
      code !== attempt.code ||
      !isDeepStrictEqual(refs, attempt.refs) ||
      witness !== attempt
    )
      return false;
    witness = undefined;
    return true;
  }
  async function sendAndSettle(delivery, permitted, settleDelivery) {
    const { refs, phase, code } = delivery;
    const settle = (state) =>
      phase === 'ack' ? settleDelivery(refs, phase, state) : settleDelivery(refs, phase, state, code);
    try {
      check((await permitted(refs)) === true);
      check((await peer.send(delivery, exchange)) === 'sent');
    } catch (error) {
      await settle('uncertain');
      throw error;
    }
    // send authenticated the MAC for this exact randomized request. No
    // issuance on uncertainty; a failed commit cannot reuse the witness.
    let pending, consumed;
    witness = delivery;
    try {
      pending = settle('sent');
      consumed = witness === undefined;
    } finally {
      witness = undefined;
    }
    check((await pending) === true && consumed);
  }
  return { verifySettlement, sendAndSettle };
}

export async function deliver({ refs, phase, code, channel, claimDelivery, settleDelivery, permitted }) {
  refs = Object.freeze({ ...refs });
  const delivery = Object.freeze(phase === 'ack' ? { refs, phase } : { refs, phase, code });
  validate(delivery, refs.home);
  check(phase !== 'ack' || code === undefined);
  check((await permitted(refs)) === true);
  check((await (phase === 'ack' ? claimDelivery(refs, phase) : claimDelivery(refs, phase, code))) === true);
  await channel.sendAndSettle(delivery, permitted, settleDelivery);
}
// Separate trusted continuation, not a retry. The claim itself returns the
// persisted, verified code. The channel checks authority again after claim.
export async function deliverDeferred({ refs, channel, claimDeferredResult, settleDelivery, permitted }) {
  refs = Object.freeze({ ...refs });
  check((await permitted(refs)) === true);
  const code = await claimDeferredResult(refs);
  const delivery = Object.freeze({ refs, phase: 'result', code });
  validate(delivery, refs.home);
  await channel.sendAndSettle(delivery, permitted, settleDelivery);
}

export async function handoff(options) {
  const { refs, native, linkNative, reserveWork, permitted } = options;
  check((await permitted(refs)) === true && (await linkNative(refs, native)) === true);
  await deliver({ ...options, phase: 'ack' });
  check((await permitted(refs)) === true);
  return reserveWork(refs, 'vpn.read');
}
