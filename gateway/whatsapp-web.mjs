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
  const available = () => open && connected();
  function bind(inbound, membership) {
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
        for (const { key, message } of messages) {
          if (!key || !message || message.protocolMessage) continue;
          const chat = key.remoteJid;
          if (typeof chat !== 'string') continue;
          const sender = chat.endsWith('@g.us') ? key.participant : chat;
          if (lid && sender === lid) continue;
          inbound({ chat, sender,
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
  function send({ chat, text }) {
    if (!open || !connected()) return false;
    return socket.sendMessage(chat, { text });
  }
  return { bind, send, available };
}
