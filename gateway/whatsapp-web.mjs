// Baileys 7.3 event surface. The caller owns linking, credentials and socket lifetime.
// Never derive our account from the inbound envelope, a group author or a display name.
export function whatsappWeb(socket, account, familyGroup) {
  const connected = () => {
    const user = socket.user?.id;
    return typeof user === 'string' && user.replace(/:[0-9]+@s\.whatsapp\.net$/, '@s.whatsapp.net') === account;
  };
  if (!connected()) throw Error('Wrong linked WhatsApp identity');
  const lid = socket.user?.lid?.replace(/:[0-9]+@lid$/, '@lid');
  let open = true;
  const groups = new Set();
  const available = () => open && connected();
  function bind(inbound, notify) {
    function membership(chat, joined) {
      if (joined) groups.add(chat);
      else groups.delete(chat);
      notify(chat, joined);
    }
    const ours = member => member?.id === account || member?.phoneNumber === account ||
      (lid && (member?.id === lid || member?.lid === lid));
    const handlers = {
      'groups.upsert': groups => {
        for (const { id, participants } of groups) {
          if (Array.isArray(participants) && participants.some(ours)) membership(id, true);
        }
      },
      'group-participants.update': ({ id, participants, action }) => {
        if (!['add', 'remove'].includes(action) || !Array.isArray(participants)) return;
        if (participants.some(ours)) membership(id, action === 'add');
        else if (familyGroup && id === familyGroup && groups.has(id)) notify(id, true);
      },
      'messages.upsert': ({ type, messages, requestId }) => {
        if (type !== 'notify' || requestId !== undefined) return;
        for (const { key, message, messageTimestamp } of messages) {
          if (!key || !message || message.protocolMessage) continue;
          const chat = key.remoteJid;
          if (typeof chat !== 'string') continue;
          const sender = chat.endsWith('@g.us') ? key.participant : chat;
          if (lid && sender === lid) continue;
          const type = chat === familyGroup && ['audio','image','video','document','sticker'].find(t => message[t+'Message']);
          const part = type && message[type+'Message'];
          if (part && (part.viewOnce || message.conversation || message.extendedTextMessage)) continue;
          const mentions = (part || message.extendedTextMessage)?.contextInfo?.mentionedJid;
          const mentioned = Array.isArray(mentions) && mentions.some(id => id === account || (lid && id === lid));
          inbound({ chat, sender, mentioned, ...(part ? { attachment: { type, part } } : {}),
            ...(chat === familyGroup ? { participantAlt: key.participantAlt } : {}), alternate: key.remoteJidAlt, timestamp: Number(messageTimestamp),
            id: key.id, fromMe: key.fromMe, text: part ? '[attachment]' : message.conversation ?? message.extendedTextMessage?.text });
        }
      },
      'connection.update': ({ connection }) => { if (connection === 'close') stop(); },
    };
    if (familyGroup && typeof socket.groupMetadata === 'function') {
      // Query only the configured group, never enumerate chats. A later leave wins.
      let changed = false;
      const previous = notify;
      notify = (chat, joined) => { if (chat === familyGroup) changed = true; previous(chat, joined); };
      Promise.resolve().then(() => socket.groupMetadata(familyGroup)).then(meta => {
        if (!changed && available() && meta?.id === familyGroup && meta.participants?.some(ours)) membership(familyGroup, true);
      }).catch(() => {});
    }
    const listeners = Object.entries(handlers).map(([name, handle]) => {
      const listener = event => {
        if (!connected()) stop();
        if (open) handle(event);
      };
      socket.ev.on(name, listener);
      return [name, listener];
    });
    function stop() {
      open = false;
      for (const [name, listener] of listeners) socket.ev.off(name, listener);
    }
    return stop;
  }
  async function send({ chat, text }) {
    if (!open || !connected()) return false;
    const result = await socket.sendMessage(chat, { text });
    const key = result?.key;
    return key?.remoteJid === chat && key.fromMe === true && typeof key.id === 'string' && key.id.length > 0;
  }
  return { bind, send, available, member: chat => groups.has(chat) };
}
