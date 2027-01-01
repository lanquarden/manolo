#!/usr/bin/env node
// Only the local home agent can request a refresh. The service chooses what to pull.
import { connect } from 'node:net';
import { join } from 'node:path';

export const socketPath = home => join(home, 'manolo/updates/control.sock');
export const commands = ['status', 'check', 'usage-check', 'apply', 'rollback'];

export async function request(home, command) {
  const socket = connect(socketPath(home));
  socket.setTimeout(240_000, () => socket.destroy(new Error('Update request timed out')));
  socket.end(command);
  let response = '';
  for await (const chunk of socket) response += chunk;
  return JSON.parse(response);
}

if (import.meta.main) {
  const command = process.argv[2] ?? 'status';
  if (!commands.includes(command) || process.argv.length > 3) {
    console.error(`Usage: manolo-update ${commands.join('|')}`);
    process.exitCode = 2;
  } else {
    try {
      const result = await request(process.env.HOME, command);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    } catch {
      console.error('Home updater unavailable; check whether it is enabled.');
      process.exitCode = 1;
    }
  }
}
