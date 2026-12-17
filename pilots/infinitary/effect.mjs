// Disposable #207 fixture. No listener accepts Infinitary deliveries or credentials.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { RELAY_ENV, workerEnv } from '../../fixtures/admission.mjs';
import { questionIdOf } from '../../src/inbox-store.mjs';
import { key } from '../../src/relay-config.mjs';
import { connectBridge, exportFormats } from './bridge.mjs';

const loopback = '127.0.0.1';
const base = port => `http://${loopback}:${port}`;
const agent = 'pilot207';
const agentByOwner = new Map([['owner', agent], ['tester', 'pilot207-other']]);
const payload = Object.freeze({ prompt: 'Which export format should I use: CSV or JSON?' });
const askPath = '/v1/inbox/question';
const label = value => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
const sourceScope = source => label(source?.home) && label(source?.task) &&
  isDeepStrictEqual(source, { home: source.home, task: source.task });

function launch(app, env) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(`../../src/${app}.mjs`, import.meta.url))], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  return {
    async url(pattern) {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        const port = pattern.exec(log)?.[1];
        if (port) return base(port);
        await sleep(20);
      }
      throw new Error(`${app} did not start: ${log}`);
    },
    async close() {
      child.kill('SIGKILL');
      await closed;
    },
  };
}

const request = (url, options) => fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) });
async function readJson(response, status, description) {
  if (response.status !== status) {
    await response.body?.cancel();
    throw new Error(`${description}: HTTP ${response.status}`);
  }
  return response.json();
}

// One test-only transport fault. Wait for the real writer's 200 (after the worker commits) but send no reply bytes
// to the downstream caller. The shim never parses or saves a receipt, and cannot forward arbitrary requests.
async function loseAck(write) {
  let dropped = false;
  const proxy = createServer(async (_req, res) => {
    try {
      const response = await write();
      await response.body?.cancel();
      if (response.status !== 200) return res.writeHead(502).end();
      dropped = true;
      res.destroy();
    } catch { res.writeHead(502).end(); }
  }).listen(0, loopback);
  try {
    await once(proxy, 'listening');
    try {
      await request(base(proxy.address().port), { method: 'POST' });
    } catch (error) {
      if (dropped && error.cause?.code === 'UND_ERR_SOCKET') {
        throw Object.assign(new Error('Manolo acknowledgment dropped by the pilot'), { code: 'PILOT_ACK_LOST' });
      }
      throw error;
    }
    throw new Error('Pilot fault did not drop a committed response');
  } finally {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  }
}

// root must be a private, disposable directory. Reopen the same root after close() to retain the binding and both DBs.
export async function startExportQuestionFixture(root, { choice } = {}) {
  // Operator-only configuration. The choice path requires an injected synthetic AXI adapter, never a real binary.
  let adapter, target, issuedHere;
  if (choice) {
    const { data, state, taskId, cardId, call } = choice;
    if (typeof call !== 'function') throw new Error('Supply the synthetic AXI fixture');
    const [home, journal] = await Promise.all([realpath(data), realpath(state)]);
    adapter = await connectBridge({ data: home, state: journal, binary: '/fixture/infinitary-axi', call });
    target = { home, journal, taskId, cardId, actions: exportFormats };
  }
  const run = await mkdtemp(join(root, 'run-'));
  const binding = join(root, 'export-question.json');
  const processes = [];
  let closing;
  const close = () => closing ??= (async () => {
    while (processes.length) await processes.pop().close();
    await rm(run, { force: true, recursive: true });
  })();
  // Deliberately do not inherit service config, model keys, proxies or a personal HOME.
  const env = { HOME: run, HOST: loopback, PORT: '0' };
  for (const name of ['TMPDIR', 'NODE_COMPILE_CACHE']) if (process.env[name]) env[name] = process.env[name];
  const credentials = {};
  const agents = {};
  const owners = {};
  try {
    for (const [owner, agentId] of agentByOwner) {
      const tokenEnv = `FIXTURE_TOKEN_${owner.toUpperCase()}`;
      const passwordEnv = `FIXTURE_PASSWORD_${owner.toUpperCase()}`;
      const token = credentials[tokenEnv] = randomBytes(24).toString('hex');
      credentials[passwordEnv] = randomBytes(24).toString('hex');
      const worker = launch('worker', { ...env, ...workerEnv([owner]), MANOLO_DATA_DIR: join(root, agentId),
        MANOLO_MODE: 'fixture', MANOLO_CODING_TOOLS: '0', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token });
      processes.push(worker);
      agents[agentId] = { url: await worker.url(/worker listening on (\d+)/), tokenEnv };
      owners[owner] = { agent: agentId, passwordEnv };
    }
    const { url: workerUrl, tokenEnv } = agents[agent];
    const bearer = { authorization: `Bearer ${credentials[tokenEnv]}` };
    const config = join(run, 'relay.json');
    await writeFile(config, JSON.stringify({ agents, owners, routes: [], inbox: [] }));
    const relay = launch('relay', { ...env, ...RELAY_ENV, MANOLO_DATA_DIR: join(root, 'relay'),
      MANOLO_RELAY_CONFIG: config, MANOLO_INTERNAL_HOST: loopback, MANOLO_INTERNAL_PORT: '0',
      MANOLO_WORK_SESSION_AGENT: Object.keys(agents).join(','), ...credentials });
    processes.push(relay);
    const internal = await relay.url(/internal listening on 127\.0\.0\.1:(\d+)/);
    const web = await relay.url(/web listening on 127\.0\.0\.1:(\d+)/);
    const browser = (owner, path, body) => {
      if (!agentByOwner.has(owner)) throw new Error('Unknown fixture owner');
      return request(web + path, { method: body ? 'POST' : 'GET', headers: {
        authorization: `Basic ${Buffer.from(`${owner}:${credentials[owners[owner].passwordEnv]}`).toString('base64')}`,
        'content-type': 'application/json', 'x-manolo-request': '1',
      }, body: body && JSON.stringify(body) });
    };
    const verifyParent = async destination => {
      const { agent: target, owner, parentTurn } = destination ?? {};
      if (target !== agent || !agentByOwner.has(owner) || typeof parentTurn !== 'string' ||
          !/^[0-9a-f]{64}$/.test(parentTurn) || !isDeepStrictEqual(destination, { agent, owner, parentTurn })) {
        throw new Error('Invalid Manolo parent scope');
      }
      const scope = await readJson(await request(`${workerUrl}/v1/turns/${parentTurn}/scope`, { headers: bearer }),
        200, 'Manolo parent scope refused');
      if (scope.owner !== owner) throw new Error('Manolo parent scope owner mismatch');
    };
    const readBinding = async () => JSON.parse(await readFile(binding, 'utf8'));
    const saveBinding = operation => writeFile(binding, JSON.stringify(operation) + '\n',
      { flag: 'wx', mode: 0o400, flush: true });
    const questionKey = operation => key('pilot207-export-question', operation.operationId);
    const writeQuestion = operation => request(internal + askPath, { method: 'POST', headers: {
      ...bearer, 'content-type': 'application/json', 'idempotency-key': questionKey(operation),
    }, body: JSON.stringify({ turnId: operation.destination.parentTurn, ...payload }) });
    const readChoice = async () => {
      const operation = await readBinding();
      const { selection, destination, questionId } = operation;
      if (!target || !isDeepStrictEqual(selection, { ...target, version: selection?.version }) ||
          questionId !== questionIdOf(agent, questionKey(operation)) || destination?.owner !== 'owner') {
        throw new Error('Outside the issued export choice');
      }
      await verifyParent(destination);
      return operation;
    };
    return {
      close,
      async admitParent(owner, id) {
        await readJson(await browser(owner, '/api/turns', { id, text: 'Pilot export setup.' }), 200, 'Admit parent');
        const agentId = agentByOwner.get(owner);
        return { agent: agentId, owner, parentTurn: key('web', owner, agentId, id) };
      },
      // Called once by the local pilot driver, never from delivery metadata or model/user output.
      async issue(source, destination) {
        if (!sourceScope(source)) throw new Error('Invalid observed source scope');
        const operation = { operationId: randomUUID(), source: structuredClone(source),
          destination: structuredClone(destination), payload };
        await verifyParent(operation.destination);
        await saveBinding(operation);
        return operation;
      },
      // The driver must independently look up this source in the disposable home. This is not a source-authentication API.
      async deliver({ operationId, source, destination, payload: proposal }, { dropAck = false } = {}) {
        const expected = await readBinding();
        if (!isDeepStrictEqual(expected, { operationId, source, destination, payload: proposal }) ||
            !isDeepStrictEqual(expected.payload, payload) || !sourceScope(expected.source) ||
            typeof expected.operationId !== 'string' || !/^[0-9a-f-]{36}$/.test(expected.operationId)) {
          throw new Error('Manolo delivery outside the issued operation');
        }
        await verifyParent(expected.destination);
        if (dropAck) return loseAck(() => writeQuestion(expected));
        return readJson(await writeQuestion(expected), 200, 'Manolo question refused');
      },
      async issueChoice(destination) {
        destination = structuredClone(destination);
        if (!target || destination?.owner !== 'owner') throw new Error('Outside the configured export parent');
        await verifyParent(destination);
        const version = await adapter.exportOffer(target.taskId, target.cardId);
        const operation = { operationId: randomUUID(), destination, selection: { ...target, version } };
        operation.questionId = questionIdOf(agent, questionKey(operation));
        await saveBinding(operation);
        const receipt = await readJson(await writeQuestion(operation), 200, 'Manolo question refused');
        if (!isDeepStrictEqual(receipt, { id: operation.questionId, status: 'open' })) {
          throw new Error('Unexpected question receipt');
        }
        issuedHere = receipt.id;
        return receipt;
      },
      async respondChoice(browserOwner, questionId, body, { dropAck = false } = {}) {
        const action = body?.answer;
        if (!exportFormats.includes(action) || !isDeepStrictEqual(body, { answer: action })) {
          throw new Error('Expected only a literal csv or json answer');
        }
        const operation = await readChoice();
        if (questionId !== operation.questionId || questionId !== issuedHere) {
          throw new Error('Outside the fresh issued question');
        }
        // browserOwner only selects which real fixture credential sends the request. No caller assertion or model
        // output can stand in for the relay receipt, which does not itself echo the action or identify the owner.
        const receipt = await readJson(await browser(browserOwner, `/api/inbox/questions/${questionId}/respond`,
          { answer: action }), 200, 'Manolo response refused');
        if (browserOwner !== operation.destination.owner || !isDeepStrictEqual(receipt,
          { id: questionId, status: 'answered', continuationTurnId: `inbox-answer-${questionId}` })) {
          throw new Error('Unexpected answer receipt');
        }
        const { taskId, cardId, version } = operation.selection;
        const dispatch = await adapter.answerOffer(taskId, cardId, version, action, { dropAck, exportFormat: true });
        return { receipt, dispatch };
      },
      async choiceStatus() {
        const { selection: { taskId, cardId, version } } = await readChoice();
        const result = await adapter.cardStatus(cardId, taskId);
        if (result.attempt.version !== version || !exportFormats.includes(result.attempt.action)) {
          throw new Error('Outside the issued export attempt');
        }
        return result;
      },
      async readInbox(owner) {
        return (await readJson(await browser(owner, '/api/inbox'), 200, 'Read owner Inbox')).questions;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
