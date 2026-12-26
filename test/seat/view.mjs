// Trusted, fixed synthetic site. No external documents, input forwarding or recording.
export function view(id) {
  const status = document.querySelector('output');
  const site = document.querySelector('section');
  const code = document.querySelector('input');
  const button = name => document.getElementById(name);
  let version = 0, signed = false, ended = false, busy = false, next;
  const send = async (op, key = '', result = '') => {
    const response = await fetch('/seat/control', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify([id, op, version, key, result]), signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw Error();
    return response.json();
  };
  function end() {
    if (ended) return;
    ended = true;
    code.value = '';
    document.body.textContent = 'Stopped — session revoked or disconnected.';
    send('stop').catch(() => {});
  }
  async function update(op) {
    if (ended) return;
    if (busy) {
      if (op !== 'pulse' && !next) next = op;
      return;
    }
    busy = true;
    try {
      let state = await send(op);
      if (ended) return;
      if (state.command) {
        if (state.command.action === 'open') site.hidden = false;
        state = await send('ack', state.command.key, signed ? 'yes' : 'no');
      }
      if (ended || state.mode === 'stopped') return end();
      version = state.version;
      const privateMode = state.mode === 'private';
      status.textContent = { agent: 'Agent controls', draining: 'Finishing agent action…',
        private: 'Private · Only you control this page. Agent paused.' }[state.mode];
      status.style.color = privateMode ? 'indigo' : 'teal';
      button('take').disabled = state.mode !== 'agent';
      button('back').disabled = !privateMode;
      code.disabled = button('login').disabled = !privateMode || signed;
    } catch { end(); } finally {
      busy = false;
      const queued = next;
      next = undefined;
      if (queued) update(queued);
    }
  }
  button('login').onclick = () => {
    signed = code.value === 'demo-only';
    code.value = '';
    button('result').textContent = signed ? 'Signed in' : 'Try again';
    if (signed) code.disabled = button('login').disabled = true;
  };
  button('take').onclick = () => { button('take').disabled = true; update('take'); };
  button('back').onclick = () => {
    button('back').disabled = true;
    code.value = '';
    code.disabled = button('login').disabled = true;
    update('return');
  };
  button('stop').onclick = end;
  addEventListener('pagehide', end);
  setInterval(() => update('pulse'), 200);
  update('pulse');
}

export const html = id => `<!doctype html><title>Pi Roam</title><body>
<h1>Task browser · offline trial</h1><output>Connecting…</output>
<p><button disabled id="take">Take control</button> <button disabled id="back">Return control</button>
<button id="stop">Stop browser</button></p>
<p>Returning control lets the agent check whether you signed in.</p>
<section hidden><h2>Example club</h2>Use only the synthetic code demo-only.
<label>Trial code <input disabled autocomplete="off" type="password"></label>
<button disabled id="login">Sign in</button> <strong id="result">Signed out</strong></section>
<script nonce="${id}">(${view})('${id}')</script>`;
