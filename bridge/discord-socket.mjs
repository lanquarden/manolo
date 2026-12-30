import { check } from './discord-policy.mjs';

// The Gateway sequence is a reconnect cursor, not the durable dispatch
// ledger. A fresh process identifies; there is no history scan or backfill.
export function discordSocket({
  config,
  token,
  connect,
  discovery,
  receive,
  candidate = () => true,
  fatal,
  now,
  online = () => {},
  random = Math.random,
  timer = setTimeout,
  clear = clearTimeout,
}) {
  const { botId, routes } = config;
  const guild = routes.some((r) => r.guildId);
  const intents =
    (guild ? 1 | 512 : 0) |
    (routes.some((r) => r.kind === 'dm') ? 4096 : 0) |
    (routes.some((r) => r.guildId && r.mention === 'optional') ? 32768 : 0);
  const budget = discovery.session_start_limit;
  check(
    discovery.url === 'wss://gateway.discord.gg' &&
      discovery.shards === 1 &&
      Number.isSafeInteger(budget?.remaining) &&
      budget.remaining > 0 &&
      budget.max_concurrency >= 1
  );
  let socket,
    retry,
    beat,
    deadline,
    session,
    seq,
    resume,
    closed = false,
    attempt = 0,
    identifyAt = 0;
  function detach() {
    online(false);
    clear(retry);
    clear(beat);
    clear(deadline);
    const previous = socket;
    socket = undefined;
    try {
      previous?.close(4000, 'disconnect');
    } catch {}
  }
  function stop() {
    closed = true;
    detach();
  }
  function fail() {
    stop();
    fatal();
  }
  function reconnect(reset = false, invalid = false) {
    detach();
    if (reset) session = seq = resume = undefined;
    const backoff = invalid
      ? 1000 + random() * 4000
      : Math.min(60000, 1000 * 2 ** Math.min(attempt, 6)) * (0.5 + random() / 2);
    attempt++;
    if (!closed) retry = timer(open, Math.max(backoff, session ? 0 : identifyAt - now()));
  }
  function open() {
    if (closed) return;
    try {
      const ws = (socket = connect((resume ?? discovery.url) + '/?v=10&encoding=json'));
      let hello = false,
        ready = false,
        resuming = false,
        awaiting = false,
        interval;
      const replay = [];
      let cursor = seq;
      function send(op, d) {
        ws.send(JSON.stringify({ op, d }));
      }
      function pulse() {
        if (socket !== ws) return;
        if (awaiting) return reconnect();
        try {
          send(1, cursor ?? null);
          awaiting = true;
          beat = timer(pulse, interval);
        } catch {
          reconnect();
        }
      }
      deadline = timer(() => {
        if (socket === ws) reconnect();
      }, 30000);
      ws.addEventListener('error', () => {
        if (socket === ws) reconnect();
      });
      ws.addEventListener('close', ({ code }) => {
        if (socket !== ws) return;
        if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) return fail();
        reconnect([4003, 4005, 4007, 4009].includes(code));
      });
      ws.addEventListener('message', ({ data }) => {
        if (socket !== ws) return;
        try {
          check(typeof data === 'string' && data.length <= 4 * 1024 * 1024);
          const { op, d, s, t } = JSON.parse(data);
          if (op === 7) return reconnect();
          if (op === 9) {
            check(typeof d === 'boolean');
            return reconnect(!d, true);
          }
          if (op === 10) {
            interval = d.heartbeat_interval;
            check(!hello && Number.isInteger(interval) && interval >= 1000 && interval <= 120000);
            hello = true;
            beat = timer(pulse, random() * interval);
            if (session) {
              resuming = true;
              send(6, { token, session_id: session, seq });
            } else {
              if (budget.remaining <= 0) return fail();
              budget.remaining--;
              identifyAt = now() + 5500;
              send(2, { token, intents, properties: { os: 'linux', browser: 'manolo', device: 'manolo' } });
            }
            return;
          }
          check(hello);
          if (op === 1) {
            clear(beat);
            send(1, cursor ?? null);
            awaiting = true;
            beat = timer(pulse, interval);
            return;
          }
          if (op === 11) {
            awaiting = false;
            return;
          }
          if (op !== 0) return;
          check(Number.isSafeInteger(s) && s >= 0 && typeof t === 'string');
          if (t === 'READY') {
            check(
              !ready && !resuming && d.user?.id === botId && d.user.bot === true && d.application?.id === botId
            );
            check(
              typeof d.session_id === 'string' &&
                d.session_id.length > 0 &&
                d.session_id.length <= 256 &&
                /^wss:\/\/gateway(?:-[a-z0-9-]+)?\.discord\.gg$/.test(d.resume_gateway_url)
            );
            session = d.session_id;
            resume = d.resume_gateway_url;
          } else if (t === 'RESUMED') check(resuming && !ready);
          else check(ready || resuming);
          if (t === 'READY' || t === 'RESUMED') {
            ready = true;
            attempt = 0;
            clear(deadline);
            online(true);
            for (const event of replay) receive(event);
            replay.length = 0;
            seq = cursor;
          }
          if (cursor !== undefined && s <= cursor) return;
          // Replayed dispatches can arrive *before* RESUMED. Accept them
          // only on this generation of an already authenticated session.
          if (t === 'MESSAGE_CREATE' && candidate(d)) {
            if (ready) receive(d);
            else {
              check(replay.length < 32);
              replay.push(d);
            }
          }
          cursor = s;
          if (ready) seq = s;
        } catch {
          fail();
        }
      });
    } catch {
      reconnect();
    }
  }
  open();
  return { stop };
}
