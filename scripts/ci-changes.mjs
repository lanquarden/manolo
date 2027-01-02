import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const common = /^(Dockerfile|\.dockerignore|package(-lock)?\.json)$/;
const home = /^(runtime\/(home|owner-name)|ops\/proxy|updates\/(controller|install|oci|release|request))\.mjs$/;
const gateway = /^(scripts\/gateway-files\.txt|bridge\/wire\.mjs)$/;
const whatsapp = /^(bridge\/|gateway\/whatsapp-(web|pair)\.mjs$)/;
const canary = /^(bridge\/(wire|transport|discord-agent)\.mjs$|home\/plugin\/|household\/plugin\/|decisions\/plugin\/|assistant\/broker\/external\/(protocol|https)\.mjs$|assistant\/(plugin|kurowire|usage-proof)\/|updates\/scripts\/kurowire(-links|-decisions)?\.mjs$|identity\/admin\/|updates\/skills\/|updates\/scripts\/publish\.mjs$)/;
export function classify(paths, gatewayFiles) {
  const result = { home: false, gateway: false, whatsapp: false, canary: false };
  for (const path of paths) {
    const shared = common.test(path);
    result.home ||= shared || home.test(path);
    result.gateway ||= shared || gatewayFiles.has(path) || gateway.test(path);
    result.whatsapp ||= shared || whatsapp.test(path);
    result.canary ||= canary.test(path);
  }
  return result;
}

export function changedPaths(before, after, cwd) {
  if (![before, after].every(value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value))) {
    throw new Error('Expected exact push commit IDs');
  }
  // --no-renames treats moves as a deletion plus an addition, covering both sides.
  return execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', before, after, '--'],
    { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const gatewayFiles = new Set(readFileSync('scripts/gateway-files.txt', 'utf8').split('\n').filter(Boolean));
  const result = classify(changedPaths(process.argv[2], process.argv[3]), gatewayFiles);
  const selected = Object.entries(result).filter(([, changed]) => changed).map(([name]) => `${name}=true\n`);
  if (selected.length) appendFileSync(process.env.GITHUB_OUTPUT, selected.join(''));
}
