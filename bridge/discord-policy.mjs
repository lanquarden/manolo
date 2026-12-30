// Trusted, single-home configuration. No inferred identities, wildcard
// destinations, role-based senders, or channel fallback for threads.
export const version = 'manolo.discord/v1';
export const snowflake = (value) =>
  typeof value === 'string' && /^[1-9]\d{16,19}$/.test(value) && BigInt(value) < 2n ** 64n;
export const slug = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
export function check(ok) {
  if (!ok) throw Error('Discord request rejected');
}
function exact(value, fields) {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === fields.length &&
      fields.every((key) => Object.hasOwn(value, key))
  );
}
export function configure(input) {
  const config = structuredClone(input);
  exact(config, ['version', 'enabled', 'revision', 'botId', 'tokenRef', 'routes']);
  const { revision, botId, tokenRef, routes } = config;
  check(
    config.enabled === true &&
      config.version === version &&
      slug(revision) &&
      snowflake(botId) &&
      slug(tokenRef) &&
      Array.isArray(routes) &&
      routes.length > 0 &&
      routes.length <= 64
  );
  const viewers = new Map(),
    agents = new Set(),
    ids = new Set(),
    targets = new Set(),
    incidents = new Set();
  for (const route of routes) {
    const { id, home, agent, kind, guildId, channelId, threadId, userIds, mention, incidentId } = route;
    exact(route, [
      'id',
      'home',
      'agent',
      'kind',
      'guildId',
      'channelId',
      'threadId',
      'userIds',
      'mention',
      ...(kind === 'dm' ? [] : ['sharedAudience']),
      ...(kind === 'incident' ? ['incidentId'] : []),
    ]);
    check(
      slug(id) &&
        !ids.has(id) &&
        typeof home === 'string' &&
        /^[a-z][a-z0-9-]{0,40}$/.test(home) &&
        home === routes[0].home
    );
    check(
      typeof agent === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(agent) &&
        !agents.has(agent)
    );
    check(
      ['dm', 'channel', 'thread', 'incident'].includes(kind) &&
        snowflake(channelId) &&
        ['required', 'optional'].includes(mention) &&
        Array.isArray(userIds) &&
        userIds.length === 1 &&
        snowflake(userIds[0]) &&
        userIds[0] !== botId
    );
    check(kind === 'dm' ? guildId === null : snowflake(guildId) && route.sharedAudience === true);
    const pin = JSON.stringify([guildId, userIds[0]]);
    check(!viewers.has(channelId) || viewers.get(channelId) === pin);
    viewers.set(channelId, pin);
    check(kind === 'thread' ? snowflake(threadId) && threadId !== channelId : threadId === null);
    if (kind === 'incident') {
      check(slug(incidentId) && !incidents.has(incidentId));
      incidents.add(incidentId);
    } else {
      const target = threadId ?? channelId;
      check(!targets.has(target));
      targets.add(target);
    }
    ids.add(id);
    agents.add(agent);
  }
  return config;
}

export function incidentInput(input, config) {
  exact(input, ['version', 'revision', 'route', 'incidentId', 'eventId', 'state', 'severity', 'title', 'summary']);
  const { route, incidentId, eventId, state, severity, title, summary } = input;
  const target = config.routes.find((r) => r.id === route);
  check(
    input.version === version &&
      input.revision === config.revision &&
      target?.kind === 'incident' &&
      target.incidentId === incidentId &&
      slug(eventId) &&
      ['open', 'update', 'resolved'].includes(state) &&
      ['info', 'warning', 'critical'].includes(severity)
  );
  for (const [text, limit] of [
    [title, 160],
    [summary, 1800],
  ])
    check(
      typeof text === 'string' &&
        text.trim() &&
        text.isWellFormed() &&
        text.length <= limit &&
        !/[\p{Cc}\p{Cf}]/u.test(text.replaceAll('\n', ''))
    );
  check(!title.includes('\n'));
  return target;
}

const human = (author, id) =>
  author?.id === id &&
  (author.bot === undefined || author.bot === false) &&
  (author.system === undefined || author.system === false);
export function source(message, route, botId, threadId, now, live = false) {
  const {
    id,
    channel_id,
    guild_id,
    author,
    type,
    message_reference: ref,
    content,
    mentions,
    attachments,
  } = message;
  check(
    snowflake(id) &&
      channel_id === (threadId ?? route.channelId) &&
      (route.guildId === null
        ? guild_id == null
        : guild_id === route.guildId || (live && guild_id === undefined)) &&
      human(author, route.userIds[0])
  );
  const age = now - Number((BigInt(id) >> 22n) + 1420070400000n);
  check(
    age >= -10000 &&
      age <= 300000 &&
      !message.webhook_id &&
      !message.application_id &&
      !message.application &&
      !message.interaction &&
      !message.interaction_metadata &&
      !message.message_snapshots &&
      !message.edited_timestamp &&
      !message.mention_everyone &&
      !(message.flags & (64 | 16384))
  );
  check(
    type === 0
      ? ref == null
      : type === 19 &&
          ref?.channel_id === channel_id &&
          snowflake(ref.message_id) &&
          (!ref.guild_id || ref.guild_id === route.guildId) &&
          (ref.type === undefined || ref.type === 0)
  );
  check(
    typeof content === 'string' &&
      content.isWellFormed() &&
      content.length <= 4000 &&
      Array.isArray(mentions) &&
      Array.isArray(attachments) &&
      attachments.length <= 1
  );
  const mention = new RegExp(`<@!?${botId}>`, 'g');
  if (route.mention === 'required') check(mentions.some((m) => m.id === botId) && content.search(mention) >= 0);
  const text = content.replace(mention, '').trim();
  check(text || attachments.length);
  return text;
}

// A public guild thread inherits its parent audience. Require a dedicated
// channel with no additional overwrite grants. Guild administrators can
// always read it: sharedAudience is mandatory, not a privacy guarantee.
function bits(value) {
  check(typeof value === 'string' && /^\d{1,24}$/.test(value));
  return BigInt(value);
}
export async function audience(get, route, botId, threadId) {
  const {
    guildId,
    channelId,
    userIds: [user],
    kind,
  } = route;
  const parent = await get(`/channels/${channelId}`);
  check(parent.id === channelId);
  if (kind === 'dm') {
    check(
      parent.type === 1 &&
        parent.guild_id == null &&
        parent.recipients?.length === 1 &&
        human(parent.recipients[0], user)
    );
    return;
  }
  check(parent.guild_id === guildId && parent.type === 0 && Array.isArray(parent.permission_overwrites));
  const overwrites = parent.permission_overwrites;
  const view = 1n << 10n,
    send = 1n << 11n,
    history = 1n << 16n,
    inThread = 1n << 38n;
  const everyone = overwrites.find((o) => o.id === guildId && o.type === 0);
  check(overwrites.length === 3 && bits(everyone?.deny) & view && !(bits(everyone.allow) & view));
  const guild = await get(`/guilds/${guildId}`);
  check(guild.id === guildId && Array.isArray(guild.roles));
  for (const id of [user, botId]) {
    const member = await get(`/guilds/${guildId}/members/${id}`);
    check(!member.pending && !member.communication_disabled_until && Array.isArray(member.roles));
    check(id === user ? human(member.user, id) : member.user?.id === botId && member.user.bot === true);
    if (id === botId) {
      check(guild.owner_id !== botId);
      for (const role of [guildId, ...member.roles])
        check(!(bits(guild.roles.find((r) => r.id === role)?.permissions) & 8n));
    }
    const permit = overwrites.find((o) => o.id === id && o.type === 1);
    let need = view | history | (kind === 'channel' ? send : inThread);
    if (id === botId && kind === 'incident') need |= send | (1n << 14n) | (1n << 35n);
    check((bits(permit?.allow) & need) === need && !(bits(permit.deny) & need));
  }
  if (threadId) {
    const thread = await get(`/channels/${threadId}`);
    check(
      thread.id === threadId &&
        thread.type === 11 &&
        thread.parent_id === channelId &&
        thread.guild_id === guildId &&
        thread.thread_metadata?.archived === false &&
        thread.thread_metadata.locked === false
    );
    if (kind === 'incident') {
      check(thread.owner_id === botId);
      const root = await get(`/channels/${channelId}/messages/${threadId}`);
      check(
        root.id === threadId &&
          root.channel_id === channelId &&
          root.author?.id === botId &&
          root.author.bot === true &&
          !root.webhook_id
      );
    }
  }
}
