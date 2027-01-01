import { collectAttachment, voiceBody } from './media.mjs';
import makeWASocket from 'baileys';
import pino from 'pino';
import { createHmac, randomUUID } from 'node:crypto';
import { devicePairing } from '../gateway/whatsapp-pair.mjs';
import { whatsappWeb } from '../gateway/whatsapp-web.mjs';
import { controllerReturns } from './deferred.mjs';
import { compileRoutes } from './routes.mjs';

// No network on construction. Pair-only and message handling are separate lifetimes.
export function device({ account, vault, pairOnly = false, onReady, make = makeWASocket }) {
  const linked = () => vault.state.creds.me?.id?.replace(/:\d+@s\.whatsapp\.net$/, '@s.whatsapp.net') === account;
  if (!/^[1-9]\d{6,14}@s\.whatsapp\.net$/.test(account) ||
      (pairOnly ? vault.state.creds.me || vault.state.creds.registered : !linked() || typeof onReady !== 'function')) {
    throw Error('Invalid device mode or identity');
  }
  let phase = 'idle', detach, stopping, shown = false;
  const socket = make({ auth: vault.state, autoConnect: false, logger: pino({ level: 'silent' }),
    syncFullHistory: false, shouldSyncHistoryMessage: () => false, autoImportGroupHistory: false,
    markOnlineOnConnect: false, emitOwnEvents: false, enableRecentMessageCache: false,
    reconnect: ({ attempt, statusCode }) => !stopping && linked() && attempt <= 6 && [408, 428, 503, 515].includes(statusCode)
      ? Math.min(30000, 1000 * 2 ** (attempt - 1)) : false });
  const pairing = pairOnly && devicePairing(socket, account, () => { if (!linked()) stop(); });
  function disconnect() {
    const release = detach;
    detach = undefined;
    release?.();
  }
  function stop() {
    if (!stopping) {
      phase = 'stopped';
      stopping = Promise.resolve().then(() => socket.destroy());
      pairing?.stop?.();
      disconnect();
    }
    return stopping;
  }
  function fail() { void stop().catch(() => { phase = 'stop-failed'; }); }
  socket.ev.on('creds.update', () => {
    if (stopping) return;
    if (vault.state.creds.me && (!linked() || (pairOnly && !shown))) return fail();
    vault.saveCreds().catch(fail);
  });
  socket.ev.on('connection.update', ({ connection, qr }) => {
    if (stopping) return;
    if (qr && (!pairOnly || linked())) return fail();
    if (connection === 'close') {
      phase = 'offline';
      disconnect();
    } else if (connection === 'open') {
      if (!linked() || detach || (pairOnly && !shown)) return fail();
      try {
        if (!pairOnly) {
          detach = onReady(socket);
          if (typeof detach !== 'function') return fail();
        }
        phase = pairOnly ? 'paired' : 'online';
      } catch { fail(); }
    }
  });
  return {
    status: () => phase, stop,
    pairingStatus: () => phase === 'paired' ? 'linked' : pairing ? pairing.status() : 'offline',
    request: () => {
      if (!pairOnly || stopping) return { status: 409 };
      const answer = pairing.request();
      if (answer.status === 200) shown = true;
      return answer;
    },
    async start() {
      if (phase !== 'idle') throw Error('Device already started');
      phase = 'connecting';
      try { await socket.connect(); } catch { fail(); throw Error('Device connection failed'); }
    },
  };
}

// Only derive these in the trusted controller environment, after pairing. Bind
// the route to this device, mode and assignment; never disclose the grant itself.
export function personalSource(key, { account, home, chat, family, grant }) {
  const tag = (...parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
  return {
    conversation: tag('private-v1', account, family ? 'family' : 'private', home, chat, grant),
    sender: tag('private-sender-v1', account, home, chat, chat),
  };
}

// A home only sees its scoped pseudonyms and input. `allowed` must independently
// validate the current assignment, policy and permission to release each reply.
export function dispatcher({ roster, ledger, key, allowed, submit, cutoff, approval, probe, deferred, privateChat = false, family = false, collect = collectAttachment }) {
  const group = family && roster.homes.find(h => h.kind === 'group')?.groups?.[0]?.chat;
  if (family && (!privateChat || !group)) throw Error('Missing family scope');
  const route = compileRoutes(roster);
  if (privateChat && (!probe || probe.kind !== 'adult' || !roster.homes.includes(probe) || probe.aliases?.length))
    throw Error('Expected single private adult');
  if (!Buffer.isBuffer(key) || key.length !== 32 || !Number.isSafeInteger(cutoff) || cutoff <= 0 ||
      typeof allowed !== 'function' || typeof submit !== 'function') throw Error('Missing dispatcher controls');
  const digest = (...parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
  const queues = new Map();
  let active = false, blocked = false, pending = 0;
  const checks = { candidates:0, verified:0, admitted:0 };
  if (deferred && (!privateChat || family || !approval || !deferred.privateApproval)) throw Error('Invalid deferred route');
  let connection;
  const releases = new Set();
  const pinned = deferred && { home:probe.home, chat:probe.chat, account:roster.account };
  const returns = deferred && controllerReturns({ ...pinned,
    revision:deferred.revision, cutoff, ledger, adapters:deferred.adapters,
    current: () => active && !blocked && connection?.available() &&
      probe.home === pinned.home && probe.chat === pinned.chat && roster.account === pinned.account &&
      allowed({ home:probe.home, kind:'adult' }) === true && deferred.privateApproval(probe.home, probe.chat),
    send: text => connection.send(text),
    block: () => { blocked = true; },
  });
  function bind(socket) {
    if (active || blocked || ledger.unresolved() !== 0 || pending !== 0) throw Error('Dispatcher unavailable');
    const web = whatsappWeb(socket, roster.account, group);
    active = true;
    connection = { available:web.available, async send(text) {
      if (pending || blocked || !active || !web.available()) throw Error('Controller unavailable');
      return (await socket.sendMessage(pinned.chat, { text, linkPreview:null }))?.key;
    } };
    const revisions = new Map();
    const epoch = family ? randomUUID() : null;
    const since = probe ? Math.max(cutoff, Math.floor(Date.now()/1000)) : cutoff;
    function accept(event) {
      const target = route(event);
      if (!target || blocked || !Number.isSafeInteger(event.timestamp) || event.timestamp <= since) return;
      let grant;
      try { grant = approval ? approval(event) : true; } catch { blocked = true; return; }
      if (!grant) return;
      if (probe) checks.admitted++;
      const { chat, sender } = event;
      const revision = revisions.get(chat);
      const current = () => !blocked && web.available() && route(event)?.home === target.home &&
        (target.kind !== 'group' || (web.member(chat) && revisions.get(chat) === revision)) &&
        (!approval || approval(event) === grant) && allowed({ ...target }) === true;
      if (pending >= 64) { blocked = true; return; }
      pending++;
      const work = (queues.get(chat) ?? Promise.resolve()).then(async () => {
        if (!current()) { blocked = true; return; }
        const ticket = ledger.claim(event);
        if (!ticket) return;
        try {
          if (!ledger.mark(ticket, 'submitted')) throw Error();
          let attachment, notice = event.oversized ? 'Message too long (4096 characters maximum).' : undefined;
          if (event.attachment) {
            if (!family || chat !== group) throw Error();
            try { attachment = await collect(event.attachment); }
            catch (e) { notice = e?.code === 'SIZE' ? 'Attachment too large (3 MiB maximum).' : 'Unsupported or unreadable attachment.'; }
            if (!current()) throw Error();
          }
          let acknowledgment;
          if (returns && event.text === returns.diagnostic) {
            if (event.alternate != null || chat !== probe.chat || sender !== chat) throw Error();
            acknowledgment = await returns.prepare(ticket,
              personalSource(key, { account:roster.account, home:target.home, chat, family, grant }), grant);
          }
          const answer = acknowledgment?.text ?? notice ?? await submit(target.home, { kind: target.kind, requestId: ticket, ...(attachment ? { attachment } : {}),
            ...(privateChat && target.kind === 'adult'
              ? personalSource(key, { account: roster.account, home: target.home, chat, family, grant })
              : { conversation: family && chat === group ? digest('family', target.home, chat, epoch, revision, grant) : digest('chat', target.home, chat),
                  sender: digest('sender', target.home, chat, sender) }), text: event.text });
          if (probe && !privateChat && answer !== '¡Buenas! Prueba de WhatsApp recibida. — Manolo') throw Error();
          if (answer === '[NO_REPLY]') return ledger.mark(ticket, 'noReply');
          if (!current()) throw Error();
          let body;
          if (family && chat === group && attachment?.type === 'audio' && answer?.voice) body = voiceBody(answer);
          else {
            if (typeof answer !== 'string' || !answer.trim() || answer.length > 4096) throw Error();
            body = privateChat || target.kind === 'group' ? { text: answer, linkPreview: null } : { text: answer };
          }
          const result = acknowledgment
            ? await acknowledgment.submit(() => socket.sendMessage(chat, body))
            : await socket.sendMessage(chat, body);
          const ack = result?.key;
          if (ack?.fromMe !== true || ack.remoteJid !== chat || typeof ack.id !== 'string' || !ack.id) throw Error();
          if (acknowledgment) acknowledgment.commit(ack.id);
          else if (!ledger.mark(ticket, 'sent', ack.id)) throw Error();
        } catch { blocked = true; ledger.mark(ticket, 'uncertain'); }
      }).catch(() => { blocked = true; }).finally(() => {
        pending--;
        if (queues.get(chat) === work) queues.delete(chat);
      });
      queues.set(chat, work);
    }
    let checking = 0, verification = Promise.resolve();
    const unbind = web.bind(event => {
      if (!probe) return accept(event);
      if (family && event.chat === group) {
        if (!web.member(group) || !Number.isSafeInteger(event.timestamp) || Math.abs(event.timestamp - Math.floor(Date.now()/1000)) > 60) return;
        if (typeof event.text === 'string' && event.text.length > 4096) event = { ...event, text: '[oversize]', oversized: true };
        if (route(event)) return accept(event);
        // Provider LID is never an implicit alias. Require the exact permitted
        // participant as alternate and corroborate both directions locally.
        const pn = event.participantAlt, lid = event.sender;
        const mapped = { ...event, sender: pn };
        if (checking >= 64 || !/^\d+@lid$/.test(lid) || !/^\d+@s\.whatsapp\.net$/.test(pn) || !route(mapped)) return;
        const store = socket.signalRepository?.lidMapping;
        if (!store) return;
        const revision = revisions.get(group);
        checking++;
        verification = verification.then(async () => {
          const reverse = await store.getPNForLID(lid);
          if ((reverse === pn || reverse === pn.replace('@', ':0@')) &&
              await store.getLIDForPN(pn, { useUSync:false }) === lid && web.available() && active &&
              revision === revisions.get(group) && web.member(group)) accept(mapped);
        }).catch(() => {}).finally(() => { checking--; });
        return;
      }
      if (checking >= 64 || event.fromMe !== false || event.chat !== event.sender ||
          (!privateChat && event.text !== 'Buenas Manolo') ||
          !Number.isSafeInteger(event.timestamp) || event.timestamp <= since ||
          Math.abs(event.timestamp - Math.floor(Date.now()/1000)) > 60) return;
      const pn = probe.chat;
      if (event.chat !== pn && event.alternate !== pn) return;
      checks.candidates++;
      if (event.chat === pn && event.alternate == null) {
        checks.verified++;
        return accept(event);
      }
      // Only provider-supplied pairs, corroborated in both directions. No lookups
      // for strangers, learned aliases, group senders or number substitutions.
      const lid = event.chat === pn ? event.alternate : event.chat;
      if (typeof lid !== 'string' || !/^[1-9]\d{0,19}@lid$/.test(lid)) return;
      const store = socket.signalRepository?.lidMapping;
      if (!store) return;
      checking++;
      verification = verification.then(async () => {
        // Baileys 7.3 returns the primary device as user:0, even for a bare LID.
        // Accept only that exact spelling or the configured phone JID.
        const reverse = await store.getPNForLID(lid);
        if ((reverse !== pn && reverse !== pn.replace('@', ':0@')) ||
            await store.getLIDForPN(pn, { useUSync:false }) !== lid ||
            !web.available() || !active) return;
        checks.verified++;
        accept({ ...event, chat: pn, sender: pn });
      }).catch(() => {}).finally(() => { checking--; });
    }, chat => revisions.set(chat, (revisions.get(chat) ?? 0) + 1));
    function receipts(updates) {
      try {
        for (const { key, update } of updates) {
          if (web.available() && key?.fromMe === true && [3, 4, 5].includes(update?.status)) ledger.receipt(key.remoteJid, key.id);
        }
      } catch { blocked = true; }
    }
    socket.ev.on('messages.update', receipts);
    return () => { active = false; unbind(); socket.ev.off('messages.update', receipts); };
  }
  async function release(request) {
    if (!active || blocked || releases.size) throw Error('Deferred settlement refused');
    const result = returns.release(request);
    releases.add(result);
    try { return await result; } finally { releases.delete(result); }
  }
  return { ...(returns && { deferred: { controllerRoute:returns.controllerRoute, proveController:returns.proveController, release } }),
    bind, drain: () => Promise.allSettled([...queues.values(), ...releases]), status: () => ({ active, pending, blocked, ...(probe ? { checks:{ ...checks } } : {}) }) };
}
