// One admission keypair per test run, shaped exactly like a deployment's: the relay is given the Ed25519 private signing
// key and its published kid, every worker is given the matching public keys and the owners it may act for. A worker never
// receives the private half - `test/admission-authority.test.mjs` asserts that from the outside, and the worker itself
// refuses private material in its key set.
//
// The keys are generated once per test process, so every relay and worker a test file spawns agrees on them without a
// committed secret, and a tampered or foreign token is one this run's workers really refuse.
import { generateKeyPairSync } from 'node:crypto';
import { ADMISSION_HEADER, OWNER_HEADER, createAdmission } from '../src/authority.mjs';

export const KID = 'fixture-1';
const pair = generateKeyPairSync('ed25519');
// The private JWK carries `d`, which is what makes it signing material; only its public fields are published.
export const privateKeyJwk = pair.privateKey.export({ format: 'jwk' });
export const publicKeysJwk = { [KID]: pair.publicKey.export({ format: 'jwk' }) };

// The relay's own authority, for tests that mint a token themselves instead of going through a relay.
export const authority = createAdmission({ privateKey: privateKeyJwk, publicKeys: publicKeysJwk, kid: KID });

// Every principal the suite's relays assert: browser owner names from the relay configs, the `telegram:`/`discord:`
// principals a messaging turn is filed under (never the bare transport user id), and paired-device subjects. This is
// fixture-only - a deployed worker's list is operator config - and it is deliberately not shared with any assertion that
// an unlisted owner is refused: those tests build their own list.
export const OWNERS = Object.freeze([
  'owner', 'tester', 'other',
  'telegram:101', 'telegram:123', 'telegram:202', 'telegram:303', 'telegram:999', 'discord:123456789012345678',
  'device:tablet', 'device:laptop',
]);

export const RELAY_ENV = Object.freeze({
  MANOLO_ADMISSION_PRIVATE_KEY: JSON.stringify(privateKeyJwk),
  MANOLO_ADMISSION_KID: KID,
});

// The worker's half of the same key set. Public keys only, as JSON keyed by kid, exactly as the worker parses them.
export const workerEnv = (owners = OWNERS) => ({
  MANOLO_ADMISSION_PUBLIC_KEYS: JSON.stringify(publicKeysJwk),
  MANOLO_OWNERS: owners.join(','),
});

// What a submitting client of the relay looks like from the worker's side: the asserted owner and the token binding it to
// the exact turn, agent and input text. Used only where a test drives a worker directly; a relay mints for itself.
export const turnHeaders = ({ turn, owner, agent, input }) => ({
  [OWNER_HEADER]: owner,
  [ADMISSION_HEADER]: authority.mint({ turn, owner, agent, input }),
});

export const ownerHeaders = owner => ({ [OWNER_HEADER]: owner });
