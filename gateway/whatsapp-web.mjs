// Baileys 7.3 event surface. The caller owns linking, credentials and socket lifetime.
// Never derive our account from the inbound envelope, a group author or a display name.
export function whatsappWeb(socket, account) {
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
        if (['add', 'remove'].includes(action) && Array.isArray(participants) && participants.some(ours)) {
          membership(id, action === 'add');
        }
      },
      'messages.upsert': ({ type, messages, requestId }) => {
        if (type !== 'notify' || requestId !== undefined) return;
        for (const { key, message, messageTimestamp } of messages) {
          if (!key || !message || message.protocolMessage) continue;
          const chat = key.remoteJid;
          if (typeof chat !== 'string') continue;
          const sender = chat.endsWith('@g.us') ? key.participant : chat;
          if (lid && sender === lid) continue;
          const mentions = message.extendedTextMessage?.contextInfo?.mentionedJid;
          const mentioned = Array.isArray(mentions) && mentions.some(id => id === account || (lid && id === lid));
          inbound({ chat, sender, mentioned, alternate: key.remoteJidAlt, timestamp: Number(messageTimestamp),
            id: key.id, fromMe: key.fromMe, text: message.conversation ?? message.extendedTextMessage?.text });
        }
      },
      'connection.update': ({ connection }) => { if (connection === 'close') stop(); },
    };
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
