import { setTimeout as sleep } from 'node:timers/promises';
import { check, snowflake } from './discord-policy.mjs';

async function bytes(response, limit) {
  check(response.body && !response.redirected && Number(response.headers.get('content-length') ?? 0) <= limit);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= limit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const decode = (body) => new TextDecoder('utf-8', { fatal: true }).decode(body);

// One serialized REST lane per bot. Conservatively pause *all* buckets on
// exhaustion (including global 429); never replay an ambiguous write.
export function discordRest({ fetch, token, active, now, wait = sleep }) {
  let notBefore = 0,
    pauses = 0,
    burst = 0,
    windowStart = now();
  async function pause() {
    const remaining = notBefore - now();
    if (remaining > 0) {
      check(remaining <= 30000);
      pauses++;
      await wait(remaining);
    }
    notBefore = 0;
  }
  async function preflight(authorize) {
    // GETs within a check can also exhaust the bucket. Never use an ACL
    // snapshot that straddled a cooldown; fail closed on sustained limits.
    for (let i = 0; i < 3; i++) {
      await pause();
      const start = pauses;
      const result = await authorize();
      await pause();
      if (start === pauses) return result;
    }
    throw Error('Discord preflight unavailable');
  }
  async function request(path, body, authorize) {
    const write = body !== undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      check(active());
      if (write) await preflight(authorize);
      else await pause();
      check(active());
      const response = await fetch('https://discord.com/api/v10' + path, {
        method: write ? 'POST' : 'GET',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'DiscordBot (https://github.com/lanquarden/manolo, 1)',
        },
        body: write ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      const reset =
        response.headers.get('x-ratelimit-remaining') === '0'
          ? Number(response.headers.get('x-ratelimit-reset-after') ?? 1)
          : 0;
      check(Number.isFinite(reset) && reset >= 0);
      notBefore = now() + Math.ceil(reset * 1000);
      if (now() - windowStart >= 1000) {
        windowStart = now();
        burst = 0;
      }
      if (++burst >= 40) {
        notBefore = Math.max(notBefore, windowStart + 1000);
        burst = 0;
        windowStart = notBefore;
      }
      const raw = decode(await bytes(response, 2 * 1024 * 1024));
      if (response.status === 429) {
        let seconds = Number(response.headers.get('retry-after'));
        try {
          const parsed = JSON.parse(raw);
          if (Number.isFinite(parsed.retry_after)) seconds = Math.max(seconds, parsed.retry_after);
        } catch {}
        check(Number.isFinite(seconds) && seconds > 0);
        notBefore = Math.max(notBefore, now() + Math.ceil(seconds * 1000));
        continue;
      }
      const data = JSON.parse(raw);
      check(active() && response.ok && data && typeof data === 'object');
      return data;
    }
    throw Error('Discord rate limited');
  }
  request.preflight = preflight;
  return request;
}

// Only the authoritative GET message supplies the URL. Never follow a
// redirect, forward credentials, or pass Discord's signed URL to the home.
export async function attachment(fetch, channel, a) {
  const { id, filename: name, content_type: type, size, url } = a;
  check(
    snowflake(id) &&
      typeof name === 'string' &&
      /^[A-Za-z0-9_-]{1,60}\.txt$/.test(name) &&
      Number.isInteger(size) &&
      size > 0 &&
      size <= 3000 &&
      typeof type === 'string' &&
      /^text\/plain(?:; ?charset=utf-8)?$/i.test(type) &&
      typeof url === 'string' &&
      url.length <= 1024
  );
  const target = new URL(url);
  check(
    target.origin === 'https://cdn.discordapp.com' &&
      !target.username &&
      !target.password &&
      !target.hash &&
      target.pathname === `/attachments/${channel}/${id}/${name}` &&
      target.href === url
  );
  const result = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000) });
  check(result.status === 200 && /^text\/plain(?:; ?charset=utf-8)?$/i.test(result.headers.get('content-type')));
  const raw = await bytes(result, size);
  check(raw.length === size);
  const text = decode(raw);
  check(text.trim() && !/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\t\r\n]/g, '')));
  return { meta: { id, name, size, contentType: 'text/plain' }, text };
}
