// Two independent connections race creation, claim, and authenticated exchange.
import { parentPort, workerData } from 'node:worker_threads';
import { sign } from 'node:crypto';
import { openDeferred, proofBytes } from '../../bridge/deferred.mjs';
import { initiativePeer } from '../../bridge/initiative.mjs';

const { barrier, path, refs, home, controller, key } = workerData;
const resultKey = Buffer.from(key);
const peer = initiativePeer({ home:refs.home, key:resultKey });
parentPort.postMessage('ready');
Atomics.wait(barrier, 0, 0, 5000);
const route = openDeferred(refs.home, 'r1', {
  path, resultKey, homeKey:home.publicKey, controllerKey:controller.publicKey,
  permitted:() => true,
  proveHome: challenge => sign(null, proofBytes(challenge), home.privateKey),
  proveController: challenge => sign(null, proofBytes(challenge), controller.privateKey),
  dispatchFence: (_, start) => start(),
  exchange(request) {
    Atomics.add(barrier, 1, 1);
    return peer.receive(request, () => 'sent');
  },
});
try { parentPort.postMessage(await route.settle(refs, 'vpn.down')); }
catch { parentPort.postMessage('refused'); }
finally { route.close(); }
