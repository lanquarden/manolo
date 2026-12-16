import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const launcher = fileURLToPath(new URL('../pilots/infinitary/offline/desktop.sh', import.meta.url));
const image = process.env.PILOT207_DESKTOP_IMAGE;
const pod = (...args) => execFileSync('podman', ['--remote=false', ...args], { encoding: 'utf8' }).trim();
const shell = (id, ...args) => pod('exec', id, ...args);

function exists(kind, name) {
  const result = spawnSync('podman', ['--remote=false', kind, 'exists', name]);
  assert.ok(result.status === 0 || result.status === 1, result.stderr?.toString());
  return result.status === 0;
}

test('desktop kit rejects names outside its disposable namespace', () => {
  for (const prefix of ['pilot207-pair', 'p207-kit-', 'p207-kit-../home', '--replace']) {
    const result = spawnSync('bash', [launcher, prefix, 'unused'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /usage:/);
  }
});

test('desktop kit runs isolated stock peers, reboots the same home, and cleans up', {
  skip: !image && 'set PILOT207_DESKTOP_IMAGE to a locally built offline fixture image',
  timeout: 120_000,
}, async () => {
  const prefix = `p207-kit-test-${randomBytes(6).toString('hex')}`;
  const env = { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9' };
  const child = spawn('bash', [launcher, prefix, image], { env });
  const closed = once(child, 'close');
  let out = '', err = '';
  try {
    await new Promise((resolve, reject) => {
      child.stderr.on('data', chunk => { err += chunk; });
      child.stdout.on('data', chunk => {
        out += chunk;
        if (out.includes('Press Enter here')) resolve();
      });
      child.once('error', reject);
      child.once('close', () => reject(new Error(`launcher closed before readiness:\n${out}${err}`)));
    });
    const home = out.match(/^home=([a-f0-9]{64})$/m)[1];
    const desk = out.match(/^desk=([a-f0-9]{64})$/m)[1];
    const [network] = JSON.parse(pod('network', 'inspect', `${prefix}-net`));
    assert.equal(network.internal, true);
    assert.equal(network.dns_enabled, false);
    for (const id of [home, desk]) {
      const [peer] = JSON.parse(pod('container', 'inspect', id));
      assert.deepEqual(Object.keys(peer.NetworkSettings.Networks), [`${prefix}-net`]);
      assert.equal(peer.Mounts?.length ?? 0, 0);
      assert.deepEqual(Object.keys(peer.HostConfig.PortBindings ?? {}), []);
      assert.equal(shell(id, 'id', '-u'), '1000');
      assert.doesNotMatch(shell(id, 'env'), /proxy=/i);
      const status = shell(id, 'grep', '-E', '^CapEff:|^NoNewPrivs:', '/proc/1/status');
      assert.match(status, /^CapEff:\s+0+$/m);
      assert.match(status, /^NoNewPrivs:\s+1$/m);
    }
    shell(home, 'test', '-f', '/state/profile/auth/models.json');
    assert.equal(spawnSync('podman', ['exec', desk, 'test', '-f', '/state/profile/auth/models.json']).status, 1);
    assert.equal(pod('exec', '-e', 'DISPLAY=:77', desk, 'xdotool', 'getdisplaygeometry'), '1280 900');
    const shot = execFileSync('podman', ['exec', '-e', 'DISPLAY=:77', desk, 'scrot', '-']);
    assert.equal(shot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

    const conflict = spawnSync('bash', [launcher, prefix, image], { env, encoding: 'utf8' });
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /network name already in use/);
    assert.equal(JSON.parse(pod('network', 'inspect', `${prefix}-net`))[0].id, network.id);
    assert.equal(exists('container', desk), true);

    const address = () => JSON.parse(pod('container', 'inspect', home))[0]
      .NetworkSettings.Networks[`${prefix}-net`].IPAddress;
    const ip = address();
    shell(home, 'mv', '/state/home.log', '/state/home.previous.log');
    pod('stop', '--time', '12', home);
    assert.equal(pod('inspect', '--format', '{{.State.ExitCode}}', home), '0');
    pod('start', home);
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) {
      const probe = spawnSync('podman', ['exec', home, 'grep', '-Fq', 'running here with no window', '/state/home.log']);
      ready = probe.status === 0;
      if (!ready) await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(ready, 'fresh windowless startup after restart');
    assert.equal(address(), ip);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end('\n');
    const [code] = await closed;
    assert.equal(code, 0, err);
    assert.equal(exists('container', `${prefix}-home`), false);
    assert.equal(exists('container', `${prefix}-desk`), false);
    assert.equal(exists('network', `${prefix}-net`), false);
  }
});
