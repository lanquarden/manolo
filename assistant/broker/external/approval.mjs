// Never served from the home. No values interpolated from review or location.
export const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Confirm one status check</title><h1>Confirm one status check</h1>
<p>Compare every field with Today. The home server attests to the session. Anyone directing it or holding the workload key can use this once before expiry.</p>
<pre id="action"></pre><button disabled id="approve">Approve once with passkey</button>
<button disabled id="revoke">Deny or revoke</button><p role="status" id="receipt"></p><script src="/approve.js" defer></script>`;

function client() {
  const action = document.querySelector('#action'),
    button = document.querySelector('#approve'),
    receipt = document.querySelector('#receipt');
  const revoke = document.querySelector('#revoke');
  const fail = () => {
    button.disabled = true;
    receipt.textContent = 'Unavailable or unknown. Do not retry. Check the broker audit.';
  };
  async function send(frame) {
    const response = await fetch('/v1/confirm', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Status-Approval': '1' },
      body: JSON.stringify(frame),
    });
    if (!response.ok) throw Error();
    return response.json();
  }
  const id = location.hash.slice(1);
  if (self !== top || (id && !/^[a-f0-9-]{36}$/.test(id))) return fail();
  addEventListener('hashchange', () => location.reload());
  send(id ? { type: 'challenge', id } : { type: 'inspect' })
    .then(({ review, challenge, credential, rpId }) => {
      action.textContent = review;
      revoke.disabled = false;
      revoke.onclick = async () => {
        revoke.disabled = true;
        button.disabled = true;
        try {
          const { status } = await send({ type: 'revoke', review });
          if (status === 'revoked') receipt.textContent = 'Revoked';
          else if (status === 'too-late') receipt.textContent = 'Too late to revoke';
          else fail();
        } catch {
          fail();
        }
      };
      if (!id) return;
      button.disabled = false;
      button.onclick = async () => {
        button.disabled = true;
        try {
          const options = PublicKeyCredential.parseRequestOptionsFromJSON({
            challenge,
            rpId,
            userVerification: 'required',
            allowCredentials: [{ type: 'public-key', id: credential }],
            timeout: 30000,
          });
          const assertion = await navigator.credentials.get({ publicKey: options });
          const { status } = await send({ type: 'approve', review, assertion: assertion.toJSON() });
          if (status !== 'approved') throw Error();
          if (!revoke.disabled) receipt.textContent = 'Approved once';
        } catch {
          fail();
        }
      };
    })
    .catch(fail);
}
export const script = `(${client.toString()})();`;
