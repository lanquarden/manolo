import { generateKeyPairSync } from 'node:crypto';
import { createAdmission } from '../../src/authority.mjs';
import { PLAN_FILING_ACTION } from '../../src/plan-declaration.mjs';

const NOW = 1_700_000_000_000;
const CATALOG_REVISION = 'a'.repeat(64);

// One minimal, real plan filing fixture. The relay handle (`owner-a` / `primary`) uses the authority token grammar; the
// plan ledger records the mapped filing identities (`pilot:user:ada` / `pilot:user:ada`), which are a different grammar.
export function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const admission = createAdmission({
    privateKey,
    publicKeys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }],
    now: () => NOW,
  });

  const owner = 'owner-a';
  const agent = 'primary';
  const planOwner = 'pilot:user:ada';
  const planAgent = 'pilot:user:ada';
  const parentSessionId = '4242';
  const originTurnId = 'turn-plan-95';
  const scope = '5c9c2f1f5a5f4bd6b1c79fb7b7f0f3e2a8d1c9b7e6f5a4b3c2d1e0f9a8b7c6d5';
  const offerId = 'item-95-offer';

  const catalog = {
    blueprints: {
      impl: {
        catalogRevision: CATALOG_REVISION,
        description: 'Implement a scoped change',
        instructions: 'Implement the slice cleanly.',
        tools: ['read', 'write', 'edit', 'bash', 'finish'],
        repository: { remote: 'lanquarden/manolo', base: 'main' },
        profile: 'standard',
      },
    },
    profiles: {
      standard: {
        id: 'standard',
        description: 'Standard profile',
        provider: 'manolo-plan-test',
        model: 'plan-model',
        thinkingLevel: 'medium',
      },
    },
  };

  const declaration = {
    board: 'private/plan',
    idempotencyKey: 'plan-95-decision-ledger',
    tasks: [
      {
        key: 'impl-1',
        blueprint: 'impl',
        assignment: 'Implement the approved plan step',
        for: `${planAgent}+impl`,
      },
    ],
  };

  const options = {
    catalog,
    owner: planOwner,
    agent: planAgent,
    parentSessionId,
    originTurnId,
    access: { authorized: true, principal: planAgent, board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: planAgent, board: 'private/plan' },
    identities: { agents: [planAgent], actors: [`${planAgent}+impl`] },
    now: NOW,
  };

  const input = {
    declaration,
    options,
    scope,
    parentSessionId,
    originTurnId,
    owner: planOwner,
    agent: planAgent,
    offerId,
  };

  const authority = { admission, owner, agent, planOwner, planAgent };

  const answer = (offer, decision = 'approve') => {
    const action = decision === 'approve'
      ? PLAN_FILING_ACTION
      : decision === 'decline'
        ? 'plan.decline'
        : undefined;
    if (action === undefined) throw new TypeError('A plan decision must be approve or decline');
    return {
      offerId: offer.offerId,
      digest: offer.digest,
      decision,
      token: admission.mintApproval({ owner, agent, action, digest: offer.digest }),
      scope: input.scope,
      options: input.options,
    };
  };

  return { authority, input, answer };
}
