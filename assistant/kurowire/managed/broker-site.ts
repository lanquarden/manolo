// Server facet only. No agent, web or environment-provided endpoint.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { binding, check, exact, origin, pin } from './protocol.mjs';
import { exchange, hash } from './https.mjs';

export const enabled = process.env.MANOLO_STATUS_V1 === 'enabled';
const dir = process.env.MANOLO_STATUS_DIR ?? '/run/manolo-status';
function load() {
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  return {
    config: read('site.json'),
    ca: read('broker-ca.pem'),
    cert: read('workload.pem'),
    key: read('workload.key'),
  };
}
function connect() {
  const files = load();
  const digest = hash(JSON.stringify(files));
  const config = JSON.parse(files.config);
  check(
    exact(config, 'protocol', 'scope', 'workload', 'serverPin') &&
      config.protocol === 'status-v1' &&
      pin(config.serverPin),
  );
  const scope = binding(config.scope);
  const url = origin(config.workload).origin + '/v1/status';
  const guard = () => {
    try {
      check(!invalid && hash(JSON.stringify(load())) === digest);
    } catch {
      invalid = true;
      throw Error('Status unavailable');
    }
  };
  const send = async (message: object) => {
    try {
      guard();
      const answer = await exchange({
        ...files,
        url,
        serverPin: config.serverPin,
        guard,
        frame: { protocol: 'status-v1', scope, message },
      });
      guard();
      return answer;
    } catch {
      return { status: 'unknown' };
    }
  };
  return { binding: scope, agent: send, owner: send, guard };
}
let instance: ReturnType<typeof connect> | undefined;
let invalid = false;
export function site() {
  if (!enabled || invalid) return;
  try {
    instance ??= connect();
    instance.guard();
    return instance;
  } catch {
    invalid = true;
    return;
  }
}
