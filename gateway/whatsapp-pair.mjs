import qrcode from 'qrcode-generator';

// Baileys supplies the actual linking challenge. Keep only the current QR
// modules in memory. Treat the modules as credentials, just like the raw QR.
export function devicePairing(socket, account, activate) {
  if (!/^[1-9][0-9]{6,14}@s\.whatsapp\.net$/.test(account) || socket.user || socket.authState?.creds?.registered) {
    throw Error('Expected an unlinked WhatsApp device');
  }
  let state = 'starting', rows, expires = 0, shown = false, first = true;
  function update({ connection, isNewLogin, qr }) {
    if (connection === 'close') return stop();
    if (connection === 'open') {
      if (!shown) return stop();
      try { activate(socket); } catch { return stop(); }
      rows = undefined;
      state = 'linked';
      socket.ev.off('connection.update', update);
    } else if (isNewLogin) {
      rows = undefined;
      state = 'reconnecting';
    } else if (qr !== undefined && state !== 'reconnecting') {
      if (typeof qr !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(qr)) return stop();
      // Default Baileys lifetime: 60 seconds initially, then 20 per rotation.
      expires = Date.now() + (first ? 60000 : 20000);
      first = false;
      try {
        const matrix = qrcode(0, 'M');
        matrix.addData(qr, 'Byte');
        matrix.make();
        const length = matrix.getModuleCount();
        rows = Array.from({ length }, (_, y) =>
          Array.from({ length }, (_, x) => matrix.isDark(y, x) ? '1' : '0').join(''));
        state = 'ready';
      } catch { stop(); }
    }
  }
  function stop() {
    rows = undefined;
    state = 'offline';
    socket.ev.off('connection.update', update);
  }
  socket.ev.on('connection.update', update);
  function status() {
    if (rows && Date.now() >= expires) {
      rows = undefined;
      state = 'starting';
    }
    return state;
  }
  function request() {
    if (status() !== 'ready') return { status: 409 };
    shown = true;
    return { status: 200, rows, displayMs: expires - Date.now() };
  }
  return { request, status, stop };
}
