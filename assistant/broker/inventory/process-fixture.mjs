// Test child: no provider, network or live configuration. One synthetic vault.
import { inventoryTrial } from './synthetic.mjs';
import { askTrial } from '../settings/ask.mjs';

const vault = 'v'.repeat(26);
const item = { vault: { id: vault }, id: 'i'.repeat(26), version: 1, publicLabel: 'Office' };
const access = { home: 'first', epoch: 1, shared: [vault], revision: 1, owner: true, ownership: 1 };
const actor = { person: 'owner', signIn: 'session' };
let inventory, preview, ask, resume;
const operations = {
  open({ binding }) {
    inventory = inventoryTrial(access.home, () => access,
      () => ({ revision: access.revision, items: [item] }), binding);
    return process.pid;
  },
  list: () => inventory.agent.list_secrets().items[0],
  prepare({ policy }) {
    preview = inventory.owner.preview(vault, null, policy);
    return preview.revision;
  },
  commit: () => inventory.owner.apply(preview),
  set({ policy }) {
    operations.prepare({ policy });
    return operations.commit();
  },
  version({ version, revision }) {
    item.version = version;
    access.revision = revision;
    return operations.list();
  },
  async begin({ file, ref, beforeFence = false }) {
    const paused = Promise.withResolvers();
    const barrier = Promise.withResolvers();
    let fences = 0;
    const source = { ...inventory, async fence(...args) {
      if (beforeFence && ++fences === 2) {
        paused.resolve();
        await barrier.promise;
      }
      return inventory.fence(...args);
    } };
    ask = askTrial({ file, inventory: source, ref, authority: () => ({
      home: access.home, requester: 'Private project / Lead / task 7', owner: actor.person, generation: 1, live: true,
    }), pause: stage => {
      if (!beforeFence && stage === 'spent') {
        paused.resolve();
        return barrier.promise;
      }
    } });
    const review = await ask.review(actor);
    const result = ask.decide(actor, { review, decision: 'approve' });
    await Promise.race([paused.promise, result]);
    resume = async () => {
      barrier.resolve();
      const { status } = await result;
      return { status, reads: ask.reads() };
    };
    return ask.state();
  },
  resume: () => resume(),
};
process.on('message', async message => {
  try { process.send({ value: await operations[message.op](message) }); }
  catch { process.send({ error: 'unavailable' }); }
});
