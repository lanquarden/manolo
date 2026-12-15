import { generateKeyPairSync, sign } from 'node:crypto';
import { outcomeBytes, outcomeNote } from '../src/board-outcome.mjs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { startRelay } from './workspace-freshness.mjs';

// Board-shaped upstream with hostile free text. The separate pinned-Board pilot
// verifies actual grants and wire compatibility, without a test double.
export const secret = 'PRIVATE_MARKER_NOT_FOR_A_CONTRIBUTOR';
const token = 'B'.repeat(43);
const channel = 'private/plan';
const principal = 'pilot:user:grace';
const actor = 'pilot:user:ada+impl';
export function root(id, blueprint = 'impl') {
  return {
    id, channel, re: null, deleted: false, text: secret,
    labels: { 'manolo.blueprint': blueprint, notes: secret }, links: ['https://private.invalid/' + secret],
    task: { epoch: 1, state: 'completed', result: 'passed', reason: secret, owner: secret, for: actor, claim: null },
    blocks: [{ schema: 'manolo.assignment', model: secret }], attachments: [{ name: secret }],
  };
}

// Test-only publisher. Real worker evidence is exercised by the isolated Pi pilot.
export function outcomeFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pin = { blueprint: 'impl', profile: 'standard', model: 'manolo-default' };
  const publisher = { actor: 'ada', agent: 'ada-agent', publicKey: publicKey.export({ format: 'jwk' }).x, pins: [pin] };
  const instance = 'b'.repeat(64);
  const scope = { instance, board: 'team', channel, id: '2', epoch: 1, assigned: actor };
  const facts = { actor: publisher.actor, agent: publisher.agent, ...pin,
    catalogRevision: 'c'.repeat(64), revision: 'd'.repeat(64), outcome: 'passed' };
  function result(patch = {}, binding = {}) {
    const note = outcomeNote({ ...facts, ...patch }, 'a'.repeat(64));
    return note + ':' + sign(null, outcomeBytes({ ...scope, ...binding }, note), privateKey).toString('base64url');
  }
  return { verification: { instance, publishers: [publisher] }, facts, result };
}

export async function sharedRelay(t, { alternate = false, verification, ...options } = {}) {
  const state = {
    requests: [], principal, status: 200, rows: [root('2'), root('3', 'review')], delay: undefined,
  };
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://local.invalid');
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    state.requests.push({ pathname, method: req.method, headers: req.headers, query: Object.fromEntries(searchParams) });
    const second = alternate && req.headers.authorization === 'Bearer ' + 'S'.repeat(43);
    const scope = second ? 'review' : channel;
    if ((!second && req.headers.authorization !== 'Bearer ' + token) || req.headers['x-board-can'] !== scope + '=read') {
      return send(401, { error: secret });
    }
    if (state.status !== 200) return send(state.status, { error: secret });
    if (pathname === '/api/board/me') return send(200, {
      principal: state.principal, actor: state.principal, profile: null, kind: 'person', can: { [scope]: ['read'] },
    });
    if (second) {
      const item = { ...root('2', 'review'), channel: scope };
      item.task.result = 'rejected';
      return send(200, pathname.endsWith('/tasks') ? { tasks: [{ message: item }] } : { message: item });
    }
    if (state.delay) await state.delay;
    if (pathname === '/api/board/tasks') {
      const tasks = state.rows.filter(row => (searchParams.get('state') === 'all' || row.task.state === searchParams.get('state')) &&
        (!searchParams.has('label') ||
        'manolo.blueprint=' + row.labels['manolo.blueprint'] === searchParams.get('label')) &&
        (!searchParams.has('after') || Number(row.id) > Number(searchParams.get('after')))).slice(0, Number(searchParams.get('limit')))
        .map(message => ({ message, last: secret, replies: 1 }));
      return send(200, { tasks, cursor: tasks.at(-1)?.message.id ?? '0' });
    }
    const message = state.substitute ?? state.rows.find(row => pathname === '/api/board/messages/' + row.id);
    return message ? send(200, { message, replies: state.replies ?? [{ text: secret }], schedules: [secret] }) : send(404, { error: secret });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/board';
  const sharedBoards = { team: {
    url, channel, blueprints: ['impl', 'review'], actors: { [actor]: 'ada' }, ...(verification && { verification }),
    readers: { owner: { principal, tokenEnv: 'BOARD_OWNER_TOKEN' } },
  } };
  if (alternate) sharedBoards.second = {
    ...sharedBoards.team, channel: 'review', readers: { owner: { principal, tokenEnv: 'SECOND_BOARD_TOKEN' } },
  };
  const relay = await startRelay(t, {
    workerUrl: 'http://127.0.0.1:1', workAgents: [], sharedBoards,
    ...options, env: { BOARD_OWNER_TOKEN: token, SECOND_BOARD_TOKEN: 'S'.repeat(43), ...options.env },
  });
  return { ...relay, state, url, token };
}
