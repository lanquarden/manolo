// Disposable rootless Podman kind only. Export KUBECONFIG (one absolute file)
// and CLUSTER (the matching manolo222-* name). Preload the offline ops image
// tagged localhost/manolo222-i1:trial, then run from the repository root:
//   podman save localhost/manolo222-i1:trial | podman exec -i "$CLUSTER-control-plane" ctr -n k8s.io images import -
//   roam/node_modules/node-linux-x64/bin/node roam/cluster/trial.mjs --disposable-kind "$CLUSTER"
// The only Service is internal to the cluster. The home proxies listen on
// loopback, not the pod network. This tests refusal on two ports, not a CNI
// firewall. A cluster admin can read grants, exec and inspect all volumes.
// A fresh namespace is retained for inspection; destroy the disposable cluster
// after testing. No external actions, grant changes or concurrent client writes
// are safe during this offline copy/rollback rehearsal.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const [flag, cluster] = process.argv.slice(2);
assert(flag === '--disposable-kind' && /^manolo222-[a-z0-9-]+$/.test(cluster));
assert(/^\/[^:]+$/.test(process.env.KUBECONFIG ?? ''));
const context = `kind-${cluster}`;
const ns = `i1-${randomBytes(4).toString('hex')}`;
const image = 'localhost/manolo222-i1:trial';
const run = (cmd, args, input) =>
  execFileSync(cmd, args, { input, encoding: 'utf8', timeout: 125000 }).trim();
function k(args, input) {
  assert(run('kubectl', ['config', 'current-context']) === context, 'wrong context');
  return run('kubectl', ['--context', context, '-n', ns, ...args], input);
}
assert(
  /^https:\/\/127\.0\.0\.1:\d+$/.test(
    k(['config', 'view', '--minify', '-o', 'jsonpath={.clusters[0].cluster.server}']),
  ),
);
assert.equal(k(['get', 'nodes', '-o', 'name']), `node/${cluster}-control-plane`);
const create = (kind, name, fields = {}, metadata = {}) =>
  k(
    ['create', '-f', '-'],
    JSON.stringify({
      apiVersion: 'v1',
      kind,
      metadata: { name, ...metadata },
      ...fields,
    }),
  );
console.log('trial namespace', ns);
create('Namespace', ns, {}, { labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } });
const homes = ['alice', 'bob'];
const members = Object.fromEntries(homes.map((n) => [n, randomBytes(32).toString('hex')]));
const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
create('ConfigMap', 'service', {
  immutable: true,
  data: Object.fromEntries(
    ['server', 'service', 'fake-booking', 'disclosure'].map((f) => [
      `${f}.mjs`,
      source(`../household/${f}.mjs`),
    ]),
  ),
});
create('ConfigMap', 'proxy', {
  immutable: true,
  data: { 'proxy.mjs': source('../ops/proxy.mjs'), passwd: 'roam:x:10001:10001::/home/roam:/bin/sh\n' },
});
const plugins = ['home', 'household'].map((name) => {
  const dir = `../${name}/plugin/`;
  const files = readdirSync(new URL(dir, import.meta.url)).filter((f) => /\.(ts|tsx|css|json)$/.test(f));
  create('ConfigMap', name, {
    immutable: true,
    data: Object.fromEntries(files.map((f) => [f, source(dir + f)])),
  });
  const folder = name === 'home' ? 'manolo-home' : name;
  return { configMap: { name, items: files.map((key) => ({ key, path: `${folder}/${key}` })) } };
});
create('Service', 'house', { spec: { selector: { app: 'house' }, ports: [{ port: 8787 }] } });
const houseIP = k(['get', 'service', 'house', '-o', 'jsonpath={.spec.clusterIP}']);
const claim = (name) =>
  create('PersistentVolumeClaim', name, {
    spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } },
  });
for (const n of [...homes, 'house']) {
  claim(n);
  create('ServiceAccount', n, { automountServiceAccountToken: false });
  const grant =
    n === 'house' ? members : { url: `http://${houseIP}:8787`, token: members[n], calendar: { events: [] } };
  create('Secret', n, { immutable: true, stringData: { grant: JSON.stringify(grant) } });
}
const disk = (claimName, name = 'data') => ({ name, persistentVolumeClaim: { claimName } });
const mount = (name, mountPath, readOnly = false) => ({ name, mountPath, readOnly });
function container(name, command, volumeMounts, options = {}) {
  return {
    name,
    image,
    imagePullPolicy: 'Never',
    command,
    volumeMounts,
    securityContext: {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    },
    ...options,
  };
}
function pod(name, serviceAccountName, containers, volumes, initContainers = []) {
  create(
    'Pod',
    name,
    {
      spec: {
        serviceAccountName,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        restartPolicy: 'Never',
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 10001,
          runAsGroup: 10001,
          fsGroup: 10001,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        containers,
        volumes,
        initContainers,
      },
    },
    { labels: { app: name } },
  );
}
const home = '/home/roam';
function boot(n, pvc = n) {
  const house = n === 'house';
  const volumes = [
    disk(pvc),
    { name: 'tmp', emptyDir: {} },
    { name: 'grant', secret: { secretName: n } },
    { name: 'code', configMap: { name: house ? 'service' : 'proxy' } },
  ];
  const mounts = [mount('data', home), mount('tmp', '/tmp'), mount('grant', '/grant', true)];
  // Node os.userInfo() needs a passwd entry even with HOME set.
  const init = [];
  if (!house) {
    const path = `${home}/.config/pi/server/default/plugins`;
    // local-path provisions a world-writable root. Roam checks home ownership.
    init.push(
      container(
        'prepare',
        [
          'sh',
          '-ec',
          // Projected roots are mode 3777; stock refuses them. Stage a private directory,
          // then expose only that directory read-only to the application.
          'umask 077; mkdir -p personal/.config/pi/server/default/plugins personal/state /stage/installed; cp -RL /source/manolo-home /source/household /stage/installed/',
        ],
        [mount('data', home), mount('plugins', '/source', true), mount('stage', '/stage')],
      ),
    );
    mounts[0].subPath = 'personal';
    volumes.push({ name: 'plugins', projected: { sources: plugins } }, { name: 'stage', emptyDir: {} });
    mounts.push(
      { ...mount('code', '/etc/passwd', true), subPath: 'passwd' },
      { ...mount('stage', path, true), subPath: 'installed' },
      { ...mount('grant', '/pilot-member.json', true), subPath: 'grant' },
      { ...mount('data', '/manolo-home/state'), subPath: 'personal/state' },
    );
  }
  const containers = house
    ? [
        container('app', ['node', '/code/server.mjs'], [...mounts, mount('code', '/code', true)], {
          env: [
            { name: 'PI_HOUSEHOLD_MEMBERS_FILE', value: '/grant/grant' },
            { name: 'PI_HOUSEHOLD_OWNER', value: 'alice' },
            { name: 'PI_HOUSEHOLD_HOST', value: '0.0.0.0' },
          ],
          readinessProbe: { tcpSocket: { port: 8787 }, periodSeconds: 1 },
        }),
      ]
    : [
        container(
          'app',
          [
            'sh',
            '-c',
            'umask 077; exec /opt/roam/node_modules/.bin/pi-roam server --port 8799 >/tmp/start 2>&1',
          ],
          mounts,
        ),
        container('proxy', ['node', '/code/proxy.mjs'], [mount('code', '/code', true)], {
          env: [{ name: 'PROXY_HOST', value: '127.0.0.1' }],
          readinessProbe: {
            periodSeconds: 2,
            timeoutSeconds: 4,
            exec: {
              command: [
                'node',
                '-e',
                "fetch('http://127.0.0.1:8080/__roam_proxy/readyz').then(r=>process.exit(+!r.ok))",
              ],
            },
          },
        }),
      ];
  pod(n, n, containers, volumes, init);
}
const ready = (n) => k(['wait', '--for=condition=Ready', `pod/${n}`, '--timeout=90s']);
const stop = (n) => k(['delete', 'pod', n, '--wait=true']);
for (const n of ['house', ...homes]) boot(n);
for (const n of ['house', ...homes]) {
  ready(n);
  console.log(n, k(['get', 'pod', n, '-o', 'jsonpath={.status.containerStatuses[0].imageID}']));
}
function verify(phase) {
  for (const n of homes) {
    const peer = homes.find((p) => p !== n);
    const ip = k(['get', 'pod', peer, '-o', 'jsonpath={.status.podIP}']);
    console.log(
      phase,
      n,
      k(
        ['exec', '-i', n, '-c', 'app', '--', 'node', '--input-type=module', '-', n, ip, houseIP, phase],
        source('probe.mjs'),
      ),
    );
  }
}
verify('seed');
stop('alice');
boot('alice');
ready('alice');
verify('replacement');

// Quiesce before copying, never mount different people's data together.
function restore(n) {
  const fresh = `${n}-restored`;
  const job = `copy-${n}`;
  claim(fresh);
  pod(
    job,
    n,
    [
      container(
        'copy',
        ['cp', '-R', '/source/.', '/target/'],
        [mount('old', '/source', true), mount('fresh', '/target')],
      ),
    ],
    [disk(n, 'old'), disk(fresh, 'fresh')],
  );
  k(['wait', '--for=jsonpath={.status.phase}=Succeeded', `pod/${job}`, '--timeout=90s']);
  stop(job);
  boot(n, fresh);
  ready(n);
}
stop('alice');
stop('house');
restore('house');
restore('alice');
verify('restored');
stop('alice');
boot('alice');
ready('alice');
verify('storage-rollback');
