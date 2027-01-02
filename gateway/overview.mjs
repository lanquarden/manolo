import { drawQR, whatsappPanel } from './whatsapp-admin.mjs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';

// No redirects, forwarded browser headers, native sessions or caller-selected targets.
function probe(home, metrics) {
  const path = metrics ? '/__manolo/metrics' : '/__roam_proxy/readyz';
  return new Promise((resolve, reject) => {
    const request = http.get(home.upstream + path, {
      agent: false, signal: AbortSignal.timeout(2000),
      headers: metrics ? { 'x-manolo-key': home.secret } : {},
    }, async response => {
      try {
        if (!metrics) return resolve(({ 200: 'Ready', 503: 'Not ready' })[response.statusCode]);
        if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/json') return resolve();
        let body = '';
        response.setEncoding('utf8');
        for await (const chunk of response) {
          body += chunk;
          if (body.length > 4096) throw Error();
        }
        resolve(JSON.parse(body));
      } catch { reject(); }
      finally { response.destroy(); }
    });
    request.on('error', reject);
  }).catch(() => undefined);
}

const missing = '<span>Unavailable</span>';
const version = value => typeof value === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : null;
const catalog = ['manolo.assistant', 'manolo.home', 'manolo.household', 'manolo.decisions', 'manolo.admin', 'manolo-updates', 'manolo.kurowire', 'manolo.usage'];
function capabilities(versions) {
  if (!versions || typeof versions !== 'object' || Array.isArray(versions)) return missing;
  if (!Object.keys(versions).length) return 'None recorded';
  const items = catalog.filter(name => version(versions[name])).map(name => `${name} ${versions[name]}`);
  if (items.length !== Object.keys(versions).length) items.push(missing);
  return items.join('<br>');
}

export async function overview(homes, started, whatsapp = false, pairingOnly = false) {
  const rows = await Promise.all(homes.map(async (home, index) => {
    const [health, metrics] = await Promise.all([probe(home, false), probe(home, true)]);
    const update = metrics?.lastOK === true ? 'Succeeded' : metrics?.lastOK === false ? 'Failed' : missing;
    const launch = home.adminHost
      ? `<p><a href="https://${home.adminHost}/" target="_blank" rel="noopener noreferrer">Open as admin ↗</a></p>` : '';
    return { health, html: `<article><h2>${home.label ?? `Assistant ${index + 1}`}</h2>
      <strong class="${health === 'Ready' ? 'ok' : 'warn'}">${health ?? 'Readiness unavailable'}</strong>
      <dl><dt>Pi Roam</dt><dd>${version(metrics?.roam) ?? missing}</dd>
      <dt>Managed capabilities</dt><dd>${capabilities(metrics?.versions)}</dd>
      <dt>Last update</dt><dd>${update}</dd>
      <dt>HTTP requests</dt><dd>${home.requests}</dd>
      <dt>HTTP 5xx errors</dt><dd>${home.errors}</dd>
      <dt>Model usage &amp; cost</dt><dd>${missing}</dd></dl>${launch}</article>` };
  }));
  const nonce = randomBytes(18).toString('base64');
  return { nonce, html: `<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>${pairingOnly ? 'WhatsApp pairing' : 'Family assistants'} · Manolo</title>
    <style nonce="${nonce}">
    body{font:1rem/1.5 system-ui;background:#f4f6f7;color:#182934;margin:3vw auto;padding:1rem;max-width:72rem}
    a{color:#075b67;font-weight:600}nav{display:flex;justify-content:space-between}h1,h2{line-height:1.2;margin-bottom:.5rem}
    section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,21rem),1fr));gap:1rem}
    article{background:white;border:1px solid #d5dfe2;border-radius:1rem;padding:0 1.25rem 1rem;overflow-wrap:anywhere}
    .ok{color:#06714d}.warn{color:#963b09}span,p{color:#526471}dl{font-size:.94rem}
    dt{margin-top:.7rem;border-top:1px solid #e6eaed;padding-top:.45rem;color:#526471}dd{margin:0;font-weight:600}
    #wa-qr{max-width:100%;height:auto;image-rendering:pixelated}
    #whatsapp textarea{display:block;width:100%;margin:.6rem 0}#whatsapp button{margin-right:.5rem}
    </style><body><main>${pairingOnly ? '<h1>WhatsApp pairing</h1><p>Only approved conversations and destinations are shown.</p>' : `<nav><a href="/">My assistant</a><a href="/__manolo/admin">Refresh status</a></nav>
    <h1>Family assistants</h1><b>${rows.filter(r => r.health === 'Ready').length} of ${rows.length} ready</b>
    <p>Read-only snapshot · ${new Date().toISOString()}</p><section>${rows.map(r => r.html).join('')}</section>
    <p>Ready checks the Roam listener. Managed versions come from the last active update receipt, not a live plugin test.
    Counts cover proxied HTTP responses on this gateway since ${started}, excluding WebSockets. Unavailable does not mean zero.</p>`}
    ${whatsapp ? `<h2>WhatsApp device</h2><article>
      <p id="wa-state" role="status">Checking device…</p>
      <button id="wa-pair" disabled>Pair device · Show QR</button>
      <div id="wa-guide" hidden><p>On the Manolo phone, open WhatsApp → Linked devices → Link a device. Scan this QR with the WhatsApp camera. Never share it.</p>
      <canvas id="wa-qr" aria-label="WhatsApp device linking QR"></canvas><br><button id="wa-hide">Hide QR</button></div>
      <p id="wa-error" role="alert"></p></article>
      <h2>WhatsApp chats</h2><p>Assigning creates a new private session. Earlier messages are not delivered.</p>
      <p role="status" id="wa-notice"></p><section id="whatsapp"></section>` : ''}
    </main><script nonce="${nonce}">${whatsapp ? `(${whatsappPanel})(${drawQR});` : ''}addEventListener('pagehide',()=>document.body.hidden=true);
    addEventListener('pageshow',e=>{if(e.persisted)location.reload()})</script></body></html>` };
}
