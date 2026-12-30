import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDiscordAgent } from './discord-agent.mjs';
import { createDiscordGateway } from './discord.mjs';
import { check, configure } from './discord-policy.mjs';
import { listen } from './wire.mjs';

export function incidentReceiver({ home, pins, handle, host = '0.0.0.0', port = 8443 }) {
  return listen({
    host,
    port,
    tls: {
      ca: pins.get('source-ca.crt'),
      cert: pins.get('source-server.crt'),
      key: pins.get('source-server.key'),
      peer: `discord-source-${home}`,
    },
    handle,
  });
}

// Standalone image only. No env-provided URLs, bearer tokens or selectable
// peers. A separate CA/CN and endpoint for the single incident producer.
export async function serveDiscord({ dir = '/run/discord', state = '/state/discord.sqlite' } = {}) {
  const read = (name) => readFileSync(join(dir, name));
  const config = configure(JSON.parse(read('routes.json')));
  const home = config.routes[0].home;
  const incidents = config.routes.some((r) => r.kind === 'incident');
  const files = [
    'routes.json',
    'agent.json',
    'agent-ca.crt',
    'agent-client.crt',
    'agent-client.key',
    `token-${config.tokenRef}`,
    ...(incidents ? ['source-ca.crt', 'source-server.crt', 'source-server.key'] : []),
  ];
  const pins = new Map(files.map((name) => [name, read(name)]));
  check(JSON.stringify(config) === JSON.stringify(JSON.parse(pins.get('routes.json'))));
  const endpoint = JSON.parse(pins.get('agent.json'));
  check(endpoint.home === home && endpoint.revision === config.revision && endpoint.botId === config.botId);
  const permitted = () => {
    try {
      return files.every((name) => pins.get(name).equals(read(name)));
    } catch {
      return false;
    }
  };
  const agent = createDiscordAgent({ dir });
  const db = new DatabaseSync(state);
  let server, watch, closing;
  const gateway = createDiscordGateway({
    config,
    db,
    agent,
    permitted,
    readToken: (ref) => pins.get(`token-${ref}`).toString().trim(),
    onFatal: fatal,
  });
  function fatal() {
    process.exitCode = 1;
    void stop();
  }
  function stop() {
    return (closing ??= (async () => {
      clearInterval(watch);
      server?.close();
      await gateway.stop();
      db.close();
    })());
  }
  try {
    await gateway.start();
    if (incidents) server = await incidentReceiver({ home, pins, handle: gateway.incident });
    if (closing) {
      server?.close();
      throw Error('Discord unavailable');
    }
    watch = setInterval(() => {
      if (!permitted()) fatal();
    }, 1000);
    return stop;
  } catch {
    await stop();
    throw Error('Discord unavailable');
  }
}

if (import.meta.main) {
  process.umask(0o077);
  if (process.env.MANOLO_DISCORD === 'enabled') {
    try {
      const stop = await serveDiscord();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    } catch {
      process.stderr.write('Discord service unavailable\n');
      process.exitCode = 1;
    }
  }
}
