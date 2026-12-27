// Runs under the dashboard nonce. Never interpolate provider or roster data into HTML.
export function drawQR(canvas, rows) {
  const scale = 5;
  canvas.width = canvas.height = (rows.length + 8) * scale;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'black';
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] === '1') ctx.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
    }
  });
}

export function whatsappPanel(drawQR) {
  const list = document.querySelector('#whatsapp');
  const notice = document.querySelector('#wa-notice');
  const url = '/__manolo/admin/whatsapp';
  const pair = document.querySelector('#wa-pair');
  const guide = document.querySelector('#wa-guide');
  const canvas = document.querySelector('#wa-qr');
  const error = document.querySelector('#wa-error');
  let timer, deadline, generation = 0, pairing = false;
  function hide() {
    generation++;
    pairing = false;
    clearTimeout(timer);
    clearTimeout(deadline);
    guide.hidden = true;
    canvas.width = 0;
  }
  document.querySelector('#wa-hide').onclick = hide;
  addEventListener('pagehide', hide);
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); });
  function device(state) {
    const labels = { starting: 'Preparing device…', ready: 'Not linked',
      reconnecting: 'Waiting for reconnection…', linked: 'Linked', offline: 'Device offline' };
    document.querySelector('#wa-state').textContent = labels[state] ?? labels.offline;
    if (state !== 'ready') hide();
    pair.disabled = pairing || state !== 'ready';
    if (state === 'linked') error.textContent = '';
  }
  async function show(request) {
    const start = performance.now();
    try {
      const response = await fetch(url + '/pair', { method: 'POST', redirect: 'error',
        headers: { 'x-manolo-pair': '1' }, signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error();
      const { rows, displayMs } = await response.json();
      if (request !== generation || document.hidden) return;
      const remaining = displayMs - (performance.now() - start);
      if (remaining <= 0) throw Error();
      drawQR(canvas, rows);
      guide.hidden = false;
      timer = setTimeout(() => { canvas.width = 0; show(request); }, remaining);
    } catch {
      if (request !== generation) return;
      hide();
      error.textContent = 'QR no longer available. Check the device status before retrying.';
      await refresh();
    }
  }
  pair.onclick = () => {
    if (pair.disabled || !confirm('Show the private WhatsApp linking QR for Manolo?')) return;
    hide();
    pairing = pair.disabled = true;
    error.textContent = '';
    deadline = setTimeout(hide, 60000);
    show(generation);
  };
  const cards = new Map();
  const element = (tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  let loading = false;
  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      const response = await fetch(url, { redirect: 'error' });
      if (!response.ok) throw Error();
      const snapshot = await response.json();
      device(snapshot.device);
      if (Array.isArray(snapshot.approvals)) {
        const nodes = snapshot.approvals.map(({ handle, home, kind, paired }, index) => {
          const card = element('article', '');
          const title = `${index + 1}. ${kind === 'group' ? 'Group' : 'DM'} → ${home}`;
          const button = element('button', paired ? 'Unpair' : 'Pair');
          button.onclick = async () => {
            const action = paired ? 'unpair' : 'pair';
            if (!confirm(`${action} ${title}?`)) return;
            button.disabled = true;
            try {
              const result = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ handle, action }) });
              if (result.status !== 204) throw Error();
              notice.textContent = 'Updated ' + title;
            } catch { notice.textContent = 'Change not confirmed. Check current status.'; }
            await refresh();
          };
          card.append(element('h3', title), element('p', paired ? 'Paired' : 'Not paired'), button);
          return card;
        });
        list.replaceChildren(...nodes);
        return;
      }
      const { routes, homes } = snapshot;
      const seen = new Set();
      for (const row of routes) {
        const key = JSON.stringify([row.revision, row.state, row.uncertain, homes]);
        seen.add(key);
        if (cards.has(key)) continue; // keep unsaved instructions while polling
        const card = element('article', '');
        const select = element('select', '');
        select.setAttribute('aria-label', 'Agent home');
        select.add(new Option('Choose home', ''));
        for (const id of homes) if (id !== row.home) select.add(new Option(id, id));
        const instructions = element('textarea', '');
        instructions.placeholder = 'Instructions for this WhatsApp chat';
        instructions.maxLength = 3500;
        instructions.rows = 4;
        if (row.allowed) {
          select.add(new Option(row.allowed, row.allowed));
          select.value = row.allowed;
          select.disabled = true;
          instructions.hidden = true;
          instructions.value = 'Use the approved home policy for this conversation.';
        }
        const result = element('p', '');
        async function change(action) {
          if (action !== 'unpair' && (!select.value || !instructions.value.trim())) {
            result.textContent = 'Choose a home and enter chat instructions.';
            return;
          }
          if (!confirm(`${action} ${row.chat}${action === 'unpair' ? '' : ' → ' + select.value}?`)) return;
          for (const button of card.querySelectorAll('button')) button.disabled = true;
          try {
            const response = await fetch(url, {
              method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ account: row.account, chat: row.chat, revision: row.revision, action,
                home: action === 'unpair' ? null : select.value, instructions: instructions.value }),
            });
            if (response.status !== 204) throw Error();
            notice.textContent = 'Updated ' + row.chat;
          } catch { notice.textContent = 'Change not confirmed. Review the current route before trying again.'; }
          for (const button of card.querySelectorAll('button')) button.disabled = false;
          await refresh();
        }
        const assign = element('button', row.home ? 'Reassign' : 'Assign');
        if (row.allowed && row.home) assign.hidden = true;
        assign.onclick = () => change(row.home ? 'reassign' : 'assign');
        card.append(element('h3', row.kind + ' · ' + row.chat), element('p', row.state + (row.home ? ' · ' + row.home : '')),
          select, instructions, assign);
        if (row.uncertain) card.append(element('p', `Unconfirmed sends: ${row.uncertain}. Reconcile before assigning; do not resend.`));
        if (row.home) {
          const remove = element('button', 'Unpair');
          remove.onclick = () => change('unpair');
          card.append(remove);
        }
        card.append(result);
        cards.set(key, card);
        if (row.home) list.append(card); else list.prepend(card);
      }
      for (const [key, card] of cards) if (!seen.has(key)) { card.remove(); cards.delete(key); }
      if (!routes.length) notice.textContent = 'No chats discovered yet.';
      else if (notice.textContent === 'No chats discovered yet.') notice.textContent = '';
    } catch {
      hide(); device('offline');
      cards.clear(); list.replaceChildren(); notice.textContent = 'Chat list unavailable.';
    } finally { loading = false; }
  }
  refresh();
  setInterval(refresh, 5000);
}
