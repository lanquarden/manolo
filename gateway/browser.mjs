// Executed before Roam's first head script, under its existing CSP nonce.
export function guard(binding, mode) {
  // Presentation only; the gateway and target Pi each check admission.
  if (mode === 'administrator') document.documentElement.dataset.manoloAdmin = 'true';
  if (mode === 'co-owner') {
    const mark = () => {
      if (!document.title.startsWith('[Admin] ')) document.title = '[Admin] ' + document.title;
    };
    mark();
    new MutationObserver(mark).observe(document.head, { subtree: true, childList: true, characterData: true });
  }
  const current = () => localStorage.getItem('manolo.binding') === binding && localStorage.getItem('pi.sign-in');
  function leave(target = 'about:blank') {
    window.stop();
    document.documentElement.replaceChildren();
    sessionStorage.clear();
    location.replace(target);
  }
  if (!current()) return leave('/__manolo/start');
  if (sessionStorage.getItem('manolo.binding') !== binding) sessionStorage.clear();
  sessionStorage.setItem('manolo.binding', binding);
  // Neither browser history restores nor an old tab should display a previous home.
  addEventListener('pagehide', () => { document.documentElement.hidden = true; });
  addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  addEventListener('storage', () => {
    if (!current()) leave();
  });
  let checking = false;
  async function check() {
    if (checking) return;
    checking = true;
    try {
      const result = await fetch('/__manolo/check', {
        method: 'POST', redirect: 'error', headers: { 'X-Manolo-Binding': binding }, signal: AbortSignal.timeout(10000),
      });
      if (result.status === 204 && current()) {
        document.documentElement.hidden = false;
        return;
      }
      if (![401, 403].includes(result.status)) throw new Error();
    } catch {
      // Offline or upstream failure isn't revocation. Keep the token for Roam's reconnect.
      document.documentElement.hidden = true;
      return;
    } finally {
      checking = false;
    }
    if (!current()) return leave();
    localStorage.clear();
    leave('/');
  }
  setInterval(check, 30000);
  addEventListener('focus', check);
  addEventListener('online', check);
}

// This page has no Roam scripts. A top-level navigation (including an OAuth
// return) never mints a credential: a separate same-origin POST does.
export async function bootstrap(delegated) {
  try {
    localStorage.clear();
    sessionStorage.clear();
    const result = await fetch('/__manolo/bootstrap', {
      method: 'POST', redirect: 'error', headers: { 'X-Manolo-Bootstrap': '1' },
    });
    if (delegated && result.status === 403) {
      document.body.textContent = 'Administrator access unavailable. Ask the home owner to verify enrollment and co-ownership, then reload.';
      return;
    }
    if (!result.ok) throw new Error();
    const { token, binding } = await result.json();
    localStorage.setItem('pi.sign-in', token);
    localStorage.setItem('manolo.binding', binding);
    location.replace('/?app=pi.coding.app');
  } catch {
    document.body.textContent = 'Sign-in unavailable. Reload to try again.';
  }
}
