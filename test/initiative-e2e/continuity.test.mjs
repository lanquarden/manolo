// Combined #299 slice: verified private DM -> sealed ack -> scoped Kurowire
// delegation with one synthetic observation -> durable home ledger -> owner web
// Work projection. Disposable servers, synthetic identities and loopback only.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import {
  BACKGROUND_CONTEXT as ctx,
  SIGN_IN_STORAGE,
  ToolResultEntry,
  callerKeyOf,
  withTicks,
} from '@earendil-works/pi-roam/v1';
import { OwnerAccess } from '@earendil-works/pi-roam/v1/server';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { person } from '@earendil-works/pi-roam/v1/testing';
import { runInitiativeDM } from '../../assistant/initiative-dm.test.mjs';
import { createScopedPair } from '../../assistant/initiative-collaboration.mjs';
import { deliverDeferred, settlementChannel } from '../../assistant/initiative-dm.mjs';
import { initiativeHome } from '../initiative-home/index.mjs';
import { initiativePeer, outcomes } from '../initiative-routing/initiative.mjs';
import { installContinuityFixture } from './fixture.mjs';

async function history(client, session, limit = 80) {
  const feed = withTicks(await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx), 'read');
  return (await feed.entries({ limit, order: 'ascending' }, ctx)).items;
}

async function tokenFor(server, principal) {
  return (await server.host.root(async (root) =>
    (await root.get(SignIns, {})).issue({
      person: principal.person,
      name: principal.name,
      provider: 'test',
      subject: principal.person,
      label: 'initiative work',
      kind: 'browser',
    }, root), ctx)).token;
}

function canonicalSlug(refs) {
  return createHash('sha256').update(JSON.stringify({
    home: refs.home,
    binding: refs.binding,
    generation: refs.generation,
    audience: refs.audience,
    thread: refs.thread,
    event: refs.event,
    initiative: refs.initiative,
  })).digest('hex');
}

function deliveryStatus(state, refs, phase) {
  const db = new DatabaseSync(state.dbPath, { readOnly: true });
  try {
    const row = db.prepare(
      `SELECT deliveries.status AS status
       FROM deliveries JOIN origins ON origins.id = deliveries.origin_id
       WHERE origins.home = ? AND origins.initiative = ? AND deliveries.phase = ?`,
    ).get(refs.home, refs.initiative, phase);
    return row?.status ?? null;
  } finally {
    db.close();
  }
}

test('verified DM initiative reaches one scoped diagnostic and an authenticated owner Work projection', { timeout: 120000 }, async () => {
  let browser, fixture;
  const states = new Map();
  try {
    const executablePath = execFileSync('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'], {
      encoding: 'utf8',
    }).trim();
    browser = await chromium.launch({ executablePath });
    await runInitiativeDM({
      async installScopedFixture(dir) {
        fixture = await installContinuityFixture(dir);
      },
      async configureHome(args) {
        const {
          server, dir, workspace, by, client, home, channel, primary,
          authorizeOrigin, permitted, readNative, verifySettlement,
        } = args;
        assert.equal(typeof verifySettlement, 'function');
        const { Work } = await import(join(dir, 'work.ts'));
        const { GridKind } = await import(join(dir, 'contract.ts'));
        const { Coordination } = await import(join(dir, 'coordination.ts'));
        const dbPath = join(server.dataDir, 'initiative-home.sqlite');
        const observation = home === 'h0' ? 'vpn.down' : 'vpn.ok';
        const state = {
          home, server, dir, workspace, by, client, channel, primary,
          Work, GridKind, Coordination, dbPath, observation,
          refs: undefined, pair: undefined, homeInstance: undefined,
          lastTask: undefined, lastOutcome: undefined, pendingClaim: undefined,
          closed: false, reopenCount: 0,
        };
        states.set(home, state);

        const facade = {
          readWork: (...args) => state.homeInstance.readWork(...args),
          async linkTask(refs, task) {
            const ok = await state.homeInstance.linkTask(refs, task);
            if (ok) state.lastTask = Object.freeze({ ...task });
            return ok;
          },
          async recordOutcome(refs, code, evidence) {
            const ok = await state.homeInstance.recordOutcome(refs, code, evidence);
            if (ok) state.lastOutcome = Object.freeze({ code, evidence: Object.freeze({ ...evidence }) });
            return ok;
          },
          projectWork: (...args) => state.homeInstance.projectWork(...args),
          listWork: (...args) => state.homeInstance.listWork(...args),
        };

        async function livePairProof(refs, code) {
          if (!state.pair || !state.lastTask || !state.lastOutcome || code !== state.lastOutcome.code)
            return false;
          if ((await state.pair.verifyTask(refs, state.lastTask)) !== true) return false;
          return (await state.pair.verifyOutcome(
            refs, state.lastTask, state.lastOutcome.code, state.lastOutcome.evidence,
          )) === true;
        }
        async function authorize(refs, context) {
          if (state.closed || !context || context.home !== home) return false;
          if (refs?.initiative === undefined) return (await authorizeOrigin(refs)) === true;
          if (!(await permitted(refs))) return false;
          if (context.kind === 'delivery' && context.phase === 'result')
            return livePairProof(refs, context.code);
          if (context.kind === 'settlement' && context.phase === 'result')
            return livePairProof(refs, context.code);
          return true;
        }
        async function authorizeOwner(viewer, initiative, scopeHome) {
          if (state.closed || scopeHome !== home) return false;
          if (!viewer || typeof viewer !== 'object' || viewer.home !== home || viewer.person !== by.person)
            return false;
          if (typeof viewer.signIn !== 'string' || !viewer.signIn) return false;
          try {
            return await state.server.host.root(async (root) => {
              const access = await root.get(OwnerAccess, {
                callerKey: callerKeyOf({ kind: 'person', person: by.person }),
              });
              return access.state.value.kind === 'live' && access.owner.value === true;
            }, ctx);
          } catch {
            return false;
          }
        }
        async function verifyNative(refs, native) {
          if (state.closed || !state.refs || !same(refs, state.refs)) return false;
          try {
            const actual = await readNative(refs);
            return same(actual, native);
          } catch {
            return false;
          }
        }
        async function verifyTask(refs, task) {
          if (state.closed || !state.pair || !same(refs, state.refs)) return false;
          try {
            return (await state.pair.verifyTask(refs, task)) === true;
          } catch {
            return false;
          }
        }
        async function verifyOutcome(refs, task, code, evidence) {
          if (state.closed || !state.pair || !same(refs, state.refs)) return false;
          try {
            return (await state.pair.verifyOutcome(refs, task, code, evidence)) === true;
          } catch {
            return false;
          }
        }
        // Phase-aware final check immediately before sending after a claim.
        // Revalidates the exact stored task, observation and current scope;
        // no constant gateway.current or cached authorization.
        async function checkLivePermitted(current) {
          if (state.closed || !state.refs || !same(current, state.refs)) return false;
          if (!state.pendingClaim || state.pendingClaim.phase !== 'result') return true;
          return livePairProof(current, state.pendingClaim.code);
        }
        state.checkLivePermitted = checkLivePermitted;
        function openHome() {
          return initiativeHome({
            home,
            db: dbPath,
            authorize,
            authorizeOwner,
            verifyNative,
            verifyTask,
            verifyOutcome,
            verifySettlement,
          });
        }
        state.homeInstance = openHome();
        state.reopen = () => {
          state.homeInstance.close();
          state.homeInstance = openHome();
          state.reopenCount++;
          fixture.bind(server.dataDir, { homeName: home, home: facade });
        };
        fixture.bind(server.dataDir, { homeName: home, home: facade });

        const guest = await person(server, { name: `Guest ${home}` }, ctx);
        const guestClient = await server.client(guest, ctx);
        const ownerToken = await tokenFor(server, by);
        const guestToken = await tokenFor(server, guest);
        state.guest = guest;
        state.guestClient = guestClient;
        state.ownerToken = ownerToken;
        state.guestToken = guestToken;
        state.origin = `http://127.0.0.1:${server.port}`;

        async function ownerPage(extraTab = false) {
          const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
          const page = await context.newPage();
          page.setDefaultTimeout(20000);
          await page.goto(`${state.origin}/_pi-roam/signed-in`);
          await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, ownerToken]);
          const second = extraTab ? await context.newPage() : undefined;
          if (second) {
            second.setDefaultTimeout(20000);
            await second.goto(`${state.origin}/_pi-roam/signed-in`);
            await second.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, ownerToken]);
          }
          return { context, page, second };
        }
        async function guestPage() {
          const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
          const page = await context.newPage();
          page.setDefaultTimeout(20000);
          await page.goto(`${state.origin}/_pi-roam/signed-in`);
          await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, guestToken]);
          return { context, page };
        }
        async function waitWorkReady(page, expected) {
          const work = page.locator('[data-manolo-work][data-work-state="ready"]');
          await work.waitFor();
          if (expected) await work.getByText(expected, { exact: true }).waitFor();
        }
        async function waitWork(page, expected) {
          await page.goto(`${state.origin}/?app=manolo.kurowire.overview`);
          await waitWorkReady(page, expected);
        }
        async function waitWorkEmpty(page) {
          await page.goto(`${state.origin}/?app=manolo.kurowire.overview`);
          const work = page.locator('[data-manolo-work][data-work-state="ready"]');
          await work.waitFor();
          await work.getByText('No work yet', { exact: true }).waitFor();
          assert.equal(await work.locator('li').count(), 0);
          assert.equal((await work.innerText()).includes(outcomes[observation]), false);
        }
        async function assertPrivateWork(page, task) {
          const text = await page.locator('[data-manolo-work]').innerText();
          const forbidden = [
            `private-${home}`, `web-only-${home}`, `unrelated-${home}`, 'channel-only',
            'Please check my VPN', 'Private notes', state.refs.initiative,
            task.request, task.grid, task.session, task.conversation,
            state.refs.event, state.refs.thread, state.refs.binding, state.refs.audience,
          ];
          for (const value of forbidden) assert.equal(text.includes(value), false, `Work leaked ${value}`);
          const dom = await page.content();
          for (const value of [
            `private-${home}`, `web-only-${home}`, `unrelated-${home}`, task.request, state.refs.initiative,
          ]) assert.equal(dom.includes(value), false, `DOM leaked ${value}`);
          const storage = await page.evaluate(() =>
            JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
          for (const value of [
            task.request, task.grid, `private-${home}`, `web-only-${home}`, state.refs.initiative,
          ]) assert.equal(storage.includes(value), false, `Storage leaked ${value}`);
          assert.equal(storage.includes(outcomes[observation]), false, 'Projection was stored in the browser');
        }

        async function probeWork() {
          const ownerWork = await client.get(state.Work, {}, ctx);
          const rows = await ownerWork.list({}, ctx);
          // The opaque initiative is legitimately returned on the authenticated
          // transport, but must not be rendered or persisted in the browser.
          assert.deepEqual(rows, [{
            initiative: state.refs.initiative,
            operation: 'vpn.read',
            status: 'complete',
            outcome: observation,
          }]);
          await assert.rejects(async () => {
            const work = await guestClient.get(state.Work, {}, ctx);
            await work.list({}, ctx);
          });
          const read = await state.homeInstance.readWork(state.refs);
          assert.ok(read?.task, 'missing private task for the complete outcome');
          const expectedRequest = `manolo:grid:${read.task.generation}:${canonicalSlug(state.refs)}`;
          assert.equal(read.task.request, expectedRequest);
          assert.equal(
            await state.pair.verifyTask(state.refs, {
              ...read.task,
              request: `${read.task.request.slice(0, -1)}${read.task.request.endsWith('0') ? '1' : '0'}`,
            }),
            false,
          );
          const target = await history(client, state.pair.harness.grant.operator);
          const toolResults = target
            .filter((entry) => ToolResultEntry.is(entry))
            .map((entry) => entry.model[0])
            .filter((message) => message.toolName === 'vpn_observe' && !message.isError);
          assert.equal(toolResults.length, 1);
          assert.deepEqual(JSON.parse(toolResults[0].content[0].text), { code: observation });
          assert.match(JSON.stringify(target), /Private notes: vpn\.ok/);
          return { rows, read };
        }

        async function verifyCompleteWork() {
          const before = state.pair.harness.counts();
          assert.deepEqual(before, { delegations: 1, observations: 1 });
          const { read } = await probeWork();
          const { context, page, second } = await ownerPage(true);
          try {
            await waitWork(page, outcomes[observation]);
            assert.equal(await page.locator('[data-manolo-work] li').count(), 1);
            await assertPrivateWork(page, read.task);

            // Reload and concurrent browser/API reads do not mutate or duplicate.
            const [ownerRows, primaryText, channelText, guestDenied, secondRows] = await Promise.all([
              page.reload().then(async () => {
                await waitWorkReady(page, outcomes[observation]);
                return page.locator('[data-manolo-work] li').count();
              }),
              (async () => JSON.stringify(await history(client, primary)))(),
              (async () => JSON.stringify(await history(client, channel)))(),
              assert.rejects(async () => {
                const work = await state.guestClient.get(state.Work, {}, ctx);
                await work.list({}, ctx);
              }).then(() => true),
              (async () => {
                if (!second) return 0;
                await waitWork(second, outcomes[observation]);
                return second.locator('[data-manolo-work] li').count();
              })(),
            ]);
            assert.equal(ownerRows, 1);
            assert.equal(guestDenied, true);
            assert.equal(secondRows, 1);
            assert.match(primaryText, new RegExp(`unrelated-${home}`));
            assert.doesNotMatch(primaryText, new RegExp(`private-${home}|Private notes`));
            assert.match(channelText, new RegExp(`private-${home}`));
            assert.doesNotMatch(channelText, new RegExp(`unrelated-${home}|web-only-${home}`));

            // Guest browser has no Work projection, and direct guest Work is denied.
            const guest = await guestPage();
            try {
              await guest.page.goto(`${state.origin}/?app=manolo.kurowire.overview`);
              await guest.page.locator('[data-manolo-shell="denied"]').waitFor({ state: 'attached' });
              assert.equal(await guest.page.locator('[data-manolo-work]').count(), 0);
              assert.equal((await guest.page.locator('body').innerText()).includes(outcomes[observation]), false);
            } finally {
              await guest.context.close();
            }

            // Closing and reopening the durable home ledger preserves the projection.
            state.reopen();
            const reopened = await probeWork();
            await page.reload();
            await waitWorkReady(page, outcomes[observation]);
            assert.equal(await page.locator('[data-manolo-work] li').count(), 1);
            await assertPrivateWork(page, reopened.read.task);

            // Live task proof is re-checked: freezing the source withholds Work until restored.
            const source = withTicks(
              await client.get(state.GridKind.contract, {
                workspace,
                thing: state.pair.harness.grant.source,
              }, ctx),
              'edit',
            );
            await source.setSettings({ frozen: true }, ctx);
            try {
              const frozenWork = await client.get(state.Work, {}, ctx);
              assert.deepEqual(await frozenWork.list({}, ctx), []);
              await waitWorkEmpty(page);
            } finally {
              await source.setSettings({ frozen: false }, ctx);
            }
            const restoredWork = await client.get(state.Work, {}, ctx);
            assert.equal((await restoredWork.list({}, ctx)).length, 1);
            await page.reload();
            await waitWorkReady(page, outcomes[observation]);

            assert.deepEqual(state.pair.harness.counts(), before);
            state.page = page;
            state.context = context;
            state.second = second;
          } catch (error) {
            state.failed = true;
            await context.close().catch(() => {});
            throw error;
          }
        }
        state.verifyCompleteWork = verifyCompleteWork;

        async function delayedDiagnosticRevoke() {
          const refs = state.refs;
          const key = randomBytes(32);
          const peer = initiativePeer({ home, key });
          const remote = initiativePeer({ home, key });
          let attempts = 0;
          const channel = settlementChannel({
            peer,
            exchange: async (envelope) => {
              attempts++;
              return remote.receive(envelope, async () => 'sent');
            },
          });
          let permittedCalls = 0;
          let revoked = false;
          await assert.rejects(deliverDeferred({
            refs,
            channel,
            permitted: async (current) => {
              permittedCalls++;
              if (permittedCalls === 1) return true;
              if (!revoked) {
                revoked = true;
                const control = await client.get(Coordination, {}, ctx);
                await control.setGrant({ ...state.pair.harness.grant, remove: true }, ctx);
              }
              return (await checkLivePermitted(current)) === true;
            },
            claimDeferredResult: hooks.claimDeferredResult,
            settleDelivery: (current, phase, disposition, ...extra) =>
              hooks.settleDelivery(current, phase, disposition, ...extra),
          }));
          assert.equal(revoked, true);
          assert.equal(attempts, 0);
          assert.equal(deliveryStatus(state, refs, 'result'), 'uncertain');
          state.reopen();
          assert.equal(deliveryStatus(state, refs, 'result'), 'uncertain');
          assert.equal(await state.homeInstance.claimDelivery(refs, 'result', observation), false);
          assert.equal(await state.homeInstance.settleDelivery(refs, 'result', 'sent', observation), false);
          assert.equal(await state.homeInstance.settleDelivery(refs, 'result', 'uncertain', observation), false);
          assert.equal(await state.homeInstance.reserveWork(refs, 'vpn.read'), false);
        }

        async function claimDelivery(refs, phase, ...extra) {
          const ok = await state.homeInstance.claimDelivery(refs, phase, ...extra);
          if (ok) {
            state.pendingClaim = Object.freeze({
              phase,
              ...(phase === 'result' ? { code: extra[0] } : {}),
            });
          }
          return ok;
        }
        function settleDelivery(refs, phase, disposition, ...extra) {
          const result = state.homeInstance.settleDelivery(refs, phase, disposition, ...extra);
          state.pendingClaim = undefined;
          return result;
        }
        async function linkTask(refs, task) {
          const ok = await state.homeInstance.linkTask(refs, task);
          if (ok) state.lastTask = Object.freeze({ ...task });
          return ok;
        }
        async function recordOutcome(refs, code, evidence) {
          const ok = await state.homeInstance.recordOutcome(refs, code, evidence);
          if (ok) state.lastOutcome = Object.freeze({ code, evidence: Object.freeze({ ...evidence }) });
          return ok;
        }

        const hooks = {
          async claimOrigin(verifiedOrigin) {
            const result = await state.homeInstance.claimOrigin(verifiedOrigin);
            state.refs = Object.freeze({ ...verifiedOrigin, initiative: result.initiative });
            return result;
          },
          linkNative: (refs, native) => state.homeInstance.linkNative(refs, native),
          claimDelivery,
          async claimDeferredResult(refs) {
            const code = await state.homeInstance.claimDeferredResult(refs);
            if (code) state.pendingClaim = Object.freeze({ phase: 'result', code });
            return code;
          },
          settleDelivery,
          reserveWork: (refs, intent) => state.homeInstance.reserveWork(refs, intent),
          linkTask,
          recordOutcome,
          permitted: checkLivePermitted,
          async afterAck(refs) {
            assert.ok(state.refs && same(state.refs, refs));
            state.pair = await createScopedPair({
              server,
              dir,
              workspace,
              by,
              client,
              home: facade,
              refs,
              observation,
            });
            return state.pair.afterAck(refs);
          },
          async awaitOutcome(refs) {
            try {
              const code = await state.pair.awaitOutcome(refs);
              assert.equal(code, observation);
              await state.verifyCompleteWork();
              if (home === 'h1') await delayedDiagnosticRevoke();
              return code;
            } catch (error) {
              state.failed = true;
              throw error;
            }
          },
          async beforeClose() {
            const failures = [];
            try {
              if (!state.verifyCompleteWork || state.failed) return;
              await state.reopen();
              const ownerWork = await client.get(state.Work, {}, ctx);
              if (home === 'h0') {
                assert.equal(deliveryStatus(state, state.refs, 'result'), 'sent');
                assert.deepEqual(state.pair.harness.counts(), { delegations: 1, observations: 1 });
                await state.page.reload();
                await waitWorkReady(state.page, outcomes[observation]);
                assert.equal(await state.page.locator('[data-manolo-work] li').count(), 1);
                assert.equal((await ownerWork.list({}, ctx)).length, 1);
                const control = await client.get(Coordination, {}, ctx);
                await control.setGrant({ ...state.pair.harness.grant, remove: true }, ctx);
                assert.deepEqual(await ownerWork.list({}, ctx), []);
                if (state.page) await waitWorkEmpty(state.page);
              } else {
                // Diagnostic grant was revoked after result claim; no result was
                // sent and Work is withheld after reopen/revocation.
                assert.deepEqual(await ownerWork.list({}, ctx), []);
                assert.equal(deliveryStatus(state, state.refs, 'result'), 'uncertain');
                if (state.page) await waitWorkEmpty(state.page);
              }
            } catch (error) {
              failures.push(error);
            } finally {
              await state.context?.close().catch(() => {});
              await state.pair?.beforeClose?.();
              state.closed = true;
              state.homeInstance?.close();
              fixture.unbind(server.dataDir);
              if (failures.length) throw failures[0];
            }
          },
        };
        return hooks;
      },
    });
    assert.equal(states.size, 2);
    assert.equal(states.get('h0').reopenCount, 2);
    assert.equal(states.get('h1').reopenCount, 3);
    console.log(
      'PASS verified DM initiative, canonical slug/tool proof, durable reopen, owner Work projection and revocation privacy',
    );
  } finally {
    await browser?.close().catch(() => {});
    fixture?.close();
  }
});
