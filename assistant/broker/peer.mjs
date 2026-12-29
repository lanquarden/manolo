// Test supervisor only. Never shipped to a home or copied to the plugin.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

export async function provision(dir, binding, options = {}) {
  // Peer identity by construction: fixed executable and script, two private
  // socketpairs, no listener, no inherited environment, no role in the frame.
  const child = spawn(process.execPath, [fileURLToPath(new URL('./service.mjs', import.meta.url))], {
    cwd: dir,
    env: {},
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const close = () => {
    child.kill('SIGKILL');
    return closed;
  };
  function channel(fd) {
    const socket = child.stdio[fd];
    const replies = createInterface({ input: socket });
    socket.on('error', close);
    let busy = false;
    return async (msg) => {
      if (busy || socket.destroyed) throw Error('unavailable');
      busy = true;
      const deadline = setTimeout(close, 4000);
      try {
        const reply = Promise.race([once(replies, 'line'), closed.then(() => [])]);
        socket.write(JSON.stringify(msg) + '\n');
        return JSON.parse((await reply)[0]);
      } catch {
        close();
        throw Error('unavailable');
      } finally {
        busy = false;
        clearTimeout(deadline);
      }
    };
  }
  const agent = channel(3),
    owner = channel(4);
  try {
    const answer = await owner({ binding, ...options });
    if (JSON.stringify(answer) !== JSON.stringify(binding)) throw Error('unavailable');
    return { binding: Object.freeze({ ...binding }), agent, owner, close, closed };
  } catch {
    await close();
    throw Error('unavailable');
  }
}
