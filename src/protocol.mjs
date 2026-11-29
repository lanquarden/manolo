// The relay↔worker wire, versioned in one place (design docs/relay-split.md §3, §8). Both components report the same
// constant on `/healthz`, so a rollout that leaves a worker a version behind is a refusal the relay can explain instead
// of a confusing 404 from a route that moved or a turn that is admitted and never answered.
//
// The refusal is deliberately narrow. A worker that reports *no* version is not skew - it is older than this contract, or
// unreachable - and the request itself is what refuses it, with the answer that surface has always used. Only a worker
// that says it speaks another number is refused here, because only then is this process's own wire the wrong one.

// The wire version. `2` is S1b: an S1 worker and an S1b relay do not merely differ in detail, they disagree about what a
// pairing success *is* - S1 forwarded a worker's `200` to the companion, S1b reports success only for a claim the relay
// approved itself - so an S1 worker under an S1b relay would keep pairing machines on its own word. A number that does not
// move with that change is a number that cannot refuse it (design §8, §14.23).
export const PROTOCOL_VERSION = 2;

// The two components that speak it. The name is the whole of what `/healthz` adds besides the number: a probe and an
// operator both need to know which process answered.
export const COMPONENT = Object.freeze({ relay: 'relay', worker: 'worker' });

// The `/healthz` body. Unauthenticated on both sides and deliberately tiny: one name and one integer, which is what a
// readiness probe reads and what the negotiation below compares.
export const healthz = component => ({ status: 'ok', component, protocol: PROTOCOL_VERSION });

// The refusal, and its whole contract: `error` is the machine-readable reason, `protocol` is what this relay speaks and
// `worker` is what the worker reported. Documented in §8, and asserted by `test/protocol.test.mjs`.
export const protocolSkew = (worker, protocol = PROTOCOL_VERSION) => ({ error: 'protocol_skew', protocol, worker });

const HEALTHZ_BODY_LIMIT = 1024;

// A bounded read of the probe body, so a compromised or misbuilt worker cannot make the relay hold an unbounded answer.
async function readSmall(answer) {
  if (!answer.ok || answer.body === null) return '';
  let size = 0;
  const chunks = [];
  for await (const chunk of answer.body) {
    size += chunk.length;
    if (size > HEALTHZ_BODY_LIMIT) return '';
    chunks.push(chunk);
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
}

/**
 * The relay's view of what a worker speaks, with a short cache. `check(url)` resolves to `protocolSkew(reported)` when the
 * worker reports an integer this relay does not speak, and to `undefined` for a matching worker, an old one that reports
 * nothing, or an unreachable one.
 *
 * Three answers, not two, and each is cached for its own window. A probe distinguishes *compatible* from *unknown*
 * because they mean opposite things about the next request: a compatible worker is one this relay has just heard from, and
 * an unknown one is a worker nothing was heard from - unreachable, or too old to report a version - whose next request
 * will refuse itself. Caching unknown as compatible was the defect: a worker that was down at probe time was then trusted
 * for half a minute after it came back speaking another version.
 *
 * So a compatible answer is kept for `compatibleMs`: a healthy rollout should not cost a second request per proxied call.
 * A refusal - and an unknown answer - are kept only for `skewMs`, so a worker that is upgraded, rolled back or restarted is
 * re-checked within seconds instead of being trusted until the relay restarts.
 *
 * The clock and the fetch are injected so the re-check can be proven without waiting for wall time or spawning a process.
 * `speaks` is the number the probing side speaks, defaulted to this module's: a comparison is symmetric - a relay one
 * version behind refuses a worker one version ahead - and both directions are what a rolled-back rollout is.
 */
export function createProtocolWatch({ fetchImpl = globalThis.fetch, now = Date.now, compatibleMs = 30_000, skewMs = 2_000, timeoutMs = 2_000, speaks = PROTOCOL_VERSION } = {}) {
  const seen = new Map();
  // `{ state: 'compatible' | 'skew' | 'unknown', worker? }`. A probe that fails is `unknown`, never `compatible`: the two
  // are only the same to a caller that does not care whether the worker answered.
  const probe = async (url, headers, signal) => {
    try {
      const answer = await fetchImpl(`${url}/healthz`, {
        redirect: 'error',
        headers,
        signal: signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
      const reported = JSON.parse(await readSmall(answer))?.protocol;
      if (!Number.isSafeInteger(reported)) return { state: 'unknown' };
      return reported === speaks ? { state: 'compatible' } : { state: 'skew', worker: reported };
    } catch {
      return { state: 'unknown' };
    }
  };
  const answerOf = entry => entry.state === 'skew' ? protocolSkew(entry.worker, speaks) : undefined;
  return {
    async check(url, { headers, signal } = {}) {
      const cached = seen.get(url);
      if (cached !== undefined && now() - cached.at < (cached.state === 'compatible' ? compatibleMs : skewMs)) {
        return answerOf(cached);
      }
      const probed = await probe(url, headers, signal);
      const entry = { ...probed, at: now() };
      seen.set(url, entry);
      return answerOf(entry);
    },
    // Used by tests, and by nothing in the request path: a caller may forget a worker it has just replaced.
    forget(url) {
      if (url === undefined) seen.clear();
      else seen.delete(url);
    },
  };
}

// One instance for the relay process: every forward and every dispatch reads this cache, so a worker is probed once per
// window rather than once per hop.
export const protocolWatch = createProtocolWatch();
