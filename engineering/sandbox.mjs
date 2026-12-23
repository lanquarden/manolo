import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';

assert.equal(process.cwd(), '/engineering');
assert.ok(
  Object.values(networkInterfaces())
    .flat()
    .every((address) => address.internal),
);
assert.equal(JSON.parse(readFileSync('/node_modules/@earendil-works/pi-roam/package.json')).version, '1.11.0');
export const dir = '/tmp/manolo-home';
export const origin = 'http://127.0.0.1:8890';
const mkdir = (path) => mkdirSync(path, { recursive: true, mode: 0o700 });

// Only loopback is shared. In particular /proc, /tmp, user data and SSH private keys are separate.
function box(name, mounts) {
  const root = `/tmp/${name}`;
  const remote = name === 'target';
  const uid = remote ? process.getuid() : 0;
  const home = '/home/pilot';
  mkdir(root);
  mkdir(`${root}/etc`);
  writeFileSync(
    `${root}/etc/passwd`,
    `pilot:x:${uid}:${uid}:Pilot:${home}:/bin/bash\nsshd:x:74:74:sshd:/var/empty:/bin/false\n`,
  );
  writeFileSync(`${root}/etc/group`, `pilot:x:${uid}:\n`);
  writeFileSync(`${root}/etc/hosts`, '127.0.0.1 localhost\n');
  const args = [
    '--unshare-user',
    '--uid',
    String(uid),
    '--gid',
    String(uid),
    '--unshare-pid',
    '--die-with-parent',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib',
    '/lib64',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--ro-bind',
    `${root}/etc`,
    '/etc',
    '--dir',
    '/var/empty',
    '--bind',
    root,
    home,
    '--setenv',
    'HOME',
    home,
    '--chdir',
    home,
    ...mounts,
  ];
  const run = (...cmd) => execFileSync('bwrap', [...args, ...cmd], { encoding: 'utf8' });
  const start = (...cmd) => spawn('bwrap', [...args, ...cmd], { stdio: ['ignore', 'pipe', 'inherit'] });
  return { root, run, start };
}

export async function machines(prepare) {
  mkdir('/tmp/work');
  mkdir(`${dir}/state`);
  mkdir(`${dir}/evidence`);
  const target = box('target', ['--bind', '/tmp/work', '/work', '--setenv', 'PATH', '/usr/bin']);
  const home = box('home', [
    '--ro-bind',
    '/node_modules',
    '/node_modules',
    '--ro-bind',
    dir,
    '/manolo-home',
    '--bind',
    `${dir}/state`,
    '/manolo-home/state',
    '--setenv',
    'PI_ROAM_PI_ENV_DAEMONS',
    '/node_modules/@earendil-works/pi-env/bin',
    ...(prepare ? ['--setenv', 'PI_HOUSEHOLD_MEMBER_FILE', '/manolo-home/member.json'] : []),
  ]);
  for (const machine of [target, home]) machine.run('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', 'key');
  cpSync(`${home.root}/key.pub`, `${target.root}/authorized_keys`);
  const hostKey = readFileSync(`${target.root}/key.pub`, 'utf8').split(' ').slice(0, 2).join(' ');
  const witness = randomUUID();
  writeFileSync(`${target.root}/witness`, witness);
  target.run('bash', '-ec', 'test ! -e /manolo-home && test ! -e /tmp/home && test ! -e /node_modules');
  home.run('bash', '-ec', 'test ! -e /work && test ! -e witness && test ! -e /tmp/target');
  const startSshd = () => target.start(
    '/usr/bin/sshd',
    '-D',
    '-e',
    '-f',
    '/dev/null',
    '-p',
    '2222',
    '-h',
    '/home/pilot/key',
    '-o',
    'LogLevel=ERROR',
    '-o',
    'ListenAddress=127.0.0.1',
    '-o',
    'PasswordAuthentication=no',
    '-o',
    'AuthorizedKeysFile=/home/pilot/authorized_keys',
    '-o',
    'PidFile=/tmp/sshd.pid',
  );
  const sshd = startSshd();
  const config = `${home.root}/.config/pi/server/default`;
  cpSync(process.env.FIXTURE_DIR ?? '/engineering/fixture', `${config}/plugins/fixture`, { recursive: true });
  if (prepare) await prepare({ config, dir });
  writeFileSync(
    `${config}/models.json`,
    JSON.stringify({
      providers: {
        fixture: {
          api: 'openai-completions',
          apiKey: 'synthetic',
          baseUrl: 'http://127.0.0.1:8888/v1',
          models: [{ id: 'scripted' }],
        },
      },
    }),
  );
  let child;
  async function boot() {
    child = home.start('bash', '-c', 'exec pi-roam server --port 8890 2>&1');
    const ready = new Promise((resolve, reject) => {
      child.once('exit', () => reject(Error('server exited before login')));
      createInterface({ input: child.stdout }).on('line', (line) => {
        const link = line.match(/http:\/\/127\.0\.0\.1:8890\/_pi-roam\/sign-in\/owner\/\S+/)?.[0];
        if (link) resolve(link);
        else if (/error|fail/i.test(line) && !line.includes('sign-in')) console.error(line.slice(0, 300));
      });
    });
    return ready;
  }
  const link = await boot();
  return {
    home,
    target,
    sshd,
    startSshd,
    hostKey,
    witness,
    link,
    async restart() {
      home.run('pi-roam', 'stop');
      return boot();
    },
    close() {
      child.kill();
      sshd.kill();
    },
  };
}

export async function login(link, device) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
  const context = await browser.newContext(
    device === 'phone' ? { viewport: { width: 390, height: 844 }, hasTouch: true } : {},
  );
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  try {
    await page.goto(link);
    await page.waitForURL(`${origin}/`);
  } catch {
    throw Error('owner sign-in failed');
  }
  page.on('pageerror', (error) => console.error(error.message.slice(0, 250)));
  return { browser, page };
}
