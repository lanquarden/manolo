// CLI entrypoint for the H1 household service. Prints no tokens, bodies or private calendar data.
import { readFileSync } from 'node:fs';
import { startHousehold } from './service.mjs';

function loadMembers() {
  if (process.env.PI_HOUSEHOLD_MEMBERS) {
    const parsed = JSON.parse(process.env.PI_HOUSEHOLD_MEMBERS);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('PI_HOUSEHOLD_MEMBERS must be an object');
    return { members: parsed, owner: process.env.PI_HOUSEHOLD_OWNER };
  }
  const file = process.env.PI_HOUSEHOLD_MEMBERS_FILE;
  if (!file) throw new Error('PI_HOUSEHOLD_MEMBERS or PI_HOUSEHOLD_MEMBERS_FILE is required');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('members file must be an object');
  if (parsed.members && typeof parsed.members === 'object' && !Array.isArray(parsed.members)) {
    return { members: parsed.members, owner: process.env.PI_HOUSEHOLD_OWNER ?? parsed.owner };
  }
  return { members: parsed, owner: process.env.PI_HOUSEHOLD_OWNER };
}

const port = Number(process.env.PI_HOUSEHOLD_PORT ?? 8787);
if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('invalid PI_HOUSEHOLD_PORT');
const host = process.env.PI_HOUSEHOLD_HOST || '127.0.0.1';
const file = process.env.PI_HOUSEHOLD_FILE || './household.sqlite';
const bookingFile = process.env.PI_HOUSEHOLD_BOOKING_FILE || undefined;
const { members, owner } = loadMembers();

const house = await startHousehold({ file, members, owner, port, host, bookingFile });
const listeningPort = new URL(house.url).port;
const shownHost = host === '0.0.0.0' || host === '::' ? host : new URL(house.url).hostname;
console.log(`household service listening on http://${shownHost}:${listeningPort}`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await house.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
