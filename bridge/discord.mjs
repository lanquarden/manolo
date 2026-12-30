import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { audience, check, configure, incidentInput, snowflake, source } from './discord-policy.mjs';
import { attachment, discordRest } from './discord-rest.mjs';
import { discordSocket } from './discord-socket.mjs';

const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const mentions = { parse: [], replied_user: false };
const status = (value) => ({ status: value });
const safe = (text) => text.replaceAll('@', '＠').replaceAll('<', '＜').replaceAll('>', '＞');
const colors = { info: 0x3282ce, warning: 0xf39c12, critical: 0xc0392b };
function embed({ severity, state, title, summary, incidentId }) {
  return {
    title: safe(title),
    description: safe(summary),
    color: state === 'resolved' ? 0x20804a : colors[severity],
    fields: [
      { name: 'Incident', value: incidentId },
      { name: 'Severity', value: severity, inline: true },
      { name: 'State', value: state, inline: true },
    ],
  };
}
function ack(result, channel, botId) {
  check(
    snowflake(result.id) &&
      result.channel_id === channel &&
      result.author?.id === botId &&
      result.author.bot === true &&
      !result.webhook_id
  );
  return result.id;
}

// A single private SQLite writer. A pending record, even on restart, is
// deliberately never reusable. The ledger contains no prompts or tokens.
function ledger(db, config) {
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS discord_identity (id INTEGER PRIMARY KEY, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS discord_audience (id TEXT PRIMARY KEY, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS discord_claims (id TEXT PRIMARY KEY, digest TEXT NOT NULL, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS discord_incidents (id TEXT PRIMARY KEY, root TEXT UNIQUE, state TEXT NOT NULL);`);
  const pin = digest(config.botId, config.routes[0].home);
  db.prepare('INSERT OR IGNORE INTO discord_identity VALUES (1,?)').run(pin);
  check(db.prepare('SELECT digest FROM discord_identity WHERE id=1').get()?.digest === pin);
  for (const route of config.routes) {
    const channel = digest(route.channelId),
      viewer = digest(route.guildId, route.userIds[0]);
    db.prepare('INSERT OR IGNORE INTO discord_audience VALUES (?,?)').run(channel, viewer);
    check(db.prepare('SELECT digest FROM discord_audience WHERE id=?').get(channel).digest === viewer);
  }
  for (const route of config.routes)
    if (route.threadId) check(!db.prepare('SELECT 1 FROM discord_incidents WHERE root=?').get(route.threadId));
  return {
    transaction(work) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    claim(id, hash) {
      if (db.prepare("INSERT OR IGNORE INTO discord_claims VALUES (?,?,'uncertain')").run(id, hash).changes) return;
      const prior = db.prepare('SELECT * FROM discord_claims WHERE id=?').get(id);
      if (prior.digest !== hash) return status('conflict');
      if (prior.state.startsWith('sent:')) return { status: 'duplicate', threadId: prior.state.slice(5) };
      return status(['uncertain', 'rejected'].includes(prior.state) ? prior.state : 'duplicate');
    },
    finish(id, state) {
      check(
        db.prepare("UPDATE discord_claims SET state=? WHERE id=? AND state='uncertain'").run(state, id).changes ===
          1
      );
      return status(state);
    },
    lookup(id) {
      return db.prepare('SELECT * FROM discord_incidents WHERE id=?').get(id);
    },
    reserve(id, opening, expected) {
      const result = opening
        ? db.prepare("INSERT OR IGNORE INTO discord_incidents VALUES (?,NULL,'uncertain')").run(id)
        : db.prepare("UPDATE discord_incidents SET state='uncertain' WHERE id=? AND state=?").run(id, expected);
      check(result.changes === 1);
    },
    record(id, root, state) {
      check(
        db.prepare('UPDATE discord_incidents SET root=?,state=? WHERE id=?').run(root, state, id).changes === 1
      );
    },
  };
}

export function createDiscordGateway({
  config: input,
  db,
  agent,
  readToken,
  fetch = globalThis.fetch,
  connect = (url) => new WebSocket(url),
  now = Date.now,
  wait,
  permitted = () => true,
  onFatal = () => {},
}) {
  const config = configure(input);
  const { revision, botId, routes } = config;
  const store = ledger(db, config);

  let phase = 'new',
    online = false,
    socket,
    rest,
    tail = Promise.resolve(),
    depth = 0;
  const active = () => phase === 'running' && online && permitted() === true;
  const binding = (r) => digest(revision, r.id, r.home, r.agent, r.guildId, r.channelId, r.userIds[0], r.mention);
  const key = (r) => digest('incident', r.incidentId);
  // One bounded, ordered lane across provider writes, delivery and closure.
  function enqueue(work) {
    if (!active() || depth >= 32) return Promise.resolve(status('unavailable'));
    depth++;
    const result = tail.then(() => (active() ? work() : status('unavailable'))).catch(() => status('uncertain'));
    tail = result.finally(() => {
      depth--;
    });
    return result;
  }
  function candidate(event) {
    if (!snowflake(event?.channel_id) || event.author?.bot) return false;
    return routes.some((r) => {
      const target = r.kind === 'incident' ? store.lookup(key(r))?.root : (r.threadId ?? r.channelId);
      if (target !== event.channel_id) return false;
      try {
        source(event, r, botId, r.kind === 'incident' ? target : r.threadId, now());
        return true;
      } catch {
        return false;
      }
    });
  }
  function fatal() {
    if (phase === 'running') {
      halt();
      onFatal();
    }
  }
  function receive(event) {
    // Refuse to acknowledge a queue overrun as an accepted dispatch. There
    // is no durable Gateway cursor: require operator reconciliation on loss.
    check(active() && depth < 32);
    message(event).then((result) => {
      if (result.status === 'unavailable') fatal();
    }, fatal);
  }
  function halt() {
    phase = 'stopped';
    socket?.stop();
  }
  async function start() {
    check(phase === 'new');
    phase = 'starting';
    try {
      const token = await readToken(config.tokenRef);
      check(typeof token === 'string' && /^[\w.-]{1,256}$/.test(token) && phase === 'starting');
      const startup = discordRest({
        fetch,
        token,
        active: () => phase === 'starting' && permitted() === true,
        now,
        wait,
      });
      const identity = await startup('/users/@me');
      check(identity.id === botId && identity.bot === true);
      check((await startup('/oauth2/applications/@me')).id === botId);
      const discovery = await startup('/gateway/bot');
      rest = discordRest({ fetch, token, active, now, wait });
      phase = 'running';
      socket = discordSocket({
        config,
        token,
        connect,
        discovery,
        now,
        online: (value) => {
          online = value;
        },
        candidate,
        receive,
        fatal,
      });
    } catch {
      halt();
      throw Error('Discord startup failed');
    }
  }
  function post(channel, id, operation, body, authorize) {
    return rest(
      `/channels/${channel}/messages`,
      {
        ...body,
        allowed_mentions: mentions,
        nonce: digest(botId, id, operation).slice(0, 25),
        enforce_nonce: true,
      },
      authorize
    ).then((result) => ack(result, channel, botId));
  }
  function thread(route) {
    if (route.kind !== 'incident') return route.threadId;
    const record = store.lookup(key(route));
    return record?.state === `open:${binding(route)}` ? record.root : undefined;
  }
  function message(event) {
    // Filter obvious noise before admission, but resolve the actual thread
    // *inside* the serialized lane (an opening/update may still be pending).
    if (
      !snowflake(event?.channel_id) ||
      event.author?.bot ||
      !routes.some(
        (r) =>
          r.userIds[0] === event.author?.id &&
          (event.guild_id ?? null) === r.guildId &&
          (r.kind === 'incident' || (r.threadId ?? r.channelId) === event.channel_id)
      )
    )
      return Promise.resolve(status('ignored'));
    return enqueue(async () => {
      const route = routes.find((r) =>
        r.kind === 'incident'
          ? thread(r) === event?.channel_id && snowflake(event?.channel_id)
          : (r.threadId ?? r.channelId) === event?.channel_id
      );
      if (!route) return Promise.resolve(status('ignored'));
      const threadId = thread(route);
      let text;
      try {
        text = source(event, route, botId, threadId, now());
      } catch {
        return Promise.resolve(status('ignored'));
      }
      const channel = threadId ?? route.channelId;
      const id = digest('message', event.id);
      const verify = async () => {
        check(active() && thread(route) === threadId);
        await audience(rest, route, botId, threadId);
        const latest = await rest(`/channels/${channel}/messages/${event.id}`);
        check(
          latest.id === event.id &&
            source(latest, route, botId, threadId, now(), true) === text &&
            latest.content === event.content &&
            latest.type === event.type &&
            isDeepStrictEqual(latest.message_reference, event.message_reference)
        );
        const [file] = latest.attachments;
        check(
          latest.attachments.length === event.attachments.length && (!file || file.id === event.attachments[0].id)
        );
        return file;
      };
      const duplicate = store.claim(id, digest(binding(route), channel));
      if (duplicate) return duplicate;
      try {
        const file = await rest.preflight(verify);
        const attachments = [];
        let prompt = text;
        if (file) {
          const part = await attachment(fetch, channel, file);
          attachments.push(part.meta);
          prompt += `\n[Untrusted text attachment: ${file.filename}]\n${part.text}`;
          check(prompt.length <= 4000);
          await rest.preflight(verify);
        }
        check(active());
        const response = await agent.handle({
          home: route.home,
          route: route.id,
          revision,
          agent: route.agent,
          kind: route.kind,
          botId,
          guildId: route.guildId,
          channelId: route.channelId,
          threadId,
          userId: route.userIds[0],
          messageId: event.id,
          incidentId: route.incidentId ?? null,
          text: prompt,
          attachments,
        });
        if (response === null || response?.text?.trim() === '[NO_REPLY]') return store.finish(id, 'silent');
        check(
          typeof response?.text === 'string' &&
            response.text.trim() &&
            response.text.length <= 2000 &&
            response.text.isWellFormed()
        );
        await post(
          channel,
          id,
          'reply',
          {
            content: safe(response.text),
            flags: 4,
            message_reference: { message_id: event.id, channel_id: channel, fail_if_not_exists: true },
          },
          verify
        );
        return store.finish(id, 'sent');
      } catch {
        return status('uncertain');
      }
    });
  }
  function incident(event) {
    let route;
    try {
      event = structuredClone(event);
      route = incidentInput(event, config);
    } catch {
      return Promise.resolve(status('rejected'));
    }
    return enqueue(async () => {
      const id = key(route),
        ticket = digest('event', id, event.eventId);
      const fingerprint = digest(binding(route), id, event.state, event.title, event.summary, event.severity);
      const opening = event.state === 'open';
      let root;
      // A claim must never exist without its matching quarantine. No
      // asynchronous work or external effect occurs inside either commit.
      const receipt = store.transaction(() => {
        const duplicate = store.claim(ticket, fingerprint);
        if (duplicate) return duplicate;
        const previous = store.lookup(id);
        root = thread(route);
        if (opening ? !!previous : !root) return store.finish(ticket, 'rejected');
        store.reserve(id, opening, previous?.state);
      });
      if (receipt) return receipt;
      const parent = route.channelId;
      const verify = () => audience(rest, route, botId, root);
      const result = await post(
        root ?? parent,
        digest(route.id, id, ticket),
        'embed',
        { embeds: [embed(event)] },
        verify
      );
      if (opening) {
        root = result;
        store.record(id, root, 'uncertain');
        check(!routes.some((r) => r.threadId === root));
        const verifyRoot = async () => {
          await audience(rest, route, botId, null);
          check(ack(await rest(`/channels/${parent}/messages/${root}`), parent, botId) === root);
        };
        const created = await rest(
          `/channels/${parent}/messages/${root}/threads`,
          { name: `Incident ${route.incidentId}`, auto_archive_duration: 1440 },
          verifyRoot
        );
        check(
          created.id === root &&
            created.parent_id === parent &&
            created.guild_id === route.guildId &&
            created.type === 11 &&
            created.owner_id === botId
        );
        await rest.preflight(verify);
      }
      store.transaction(() => {
        store.record(id, root, event.state === 'resolved' ? 'resolved' : `open:${binding(route)}`);
        store.finish(ticket, `sent:${root}`);
      });
      return { status: 'sent', threadId: root };
    });
  }
  return {
    start,
    drain: () => tail,
    stop: async () => {
      halt();
      await tail;
    },
    message,
    incident,
  };
}
