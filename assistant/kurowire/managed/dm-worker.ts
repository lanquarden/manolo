import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allow, constant, contribute, deny, until } from '@earendil-works/pi-roam/v1';
import { conversationId, inputAuthor, inputDraft } from '@earendil-works/pi-roam/v1/harness';
import { ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import {
  hook,
  InboxDoc,
  LiveDoc,
  type SubmissionId,
  ToolTask,
  type Tx,
  WorkerRuntime,
} from '@earendil-works/pi-roam/v1/worker';
import {
  HarnessSettings,
  type RunSettings,
  SessionHarness,
  SessionSettings,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { DMFence } from './dm.ts';
import { kurowirePlugin } from './plugin.ts';
import type { PluginHost } from './root.ts';

const id = conversationId(ROOT_MAIN);

// Even an idle worker can have queued writes. Durable applies them before
// user inputs, so a sole input alone would not ensure an isolated turn.
export async function clean(tx: Tx, cursor: number) {
  const live = await tx.doc(LiveDoc, id);
  const last = await tx.scanEntries({ conversationId: id, order: 'descending' }, 1);
  return (
    !live.run &&
    !live.runFailure &&
    (last.items[0]?.id ?? -1) === cursor &&
    !(await tx.doc(InboxDoc, id)).items.length
  );
}

// Throw inside the admission commit to roll it back if another input joined.
export async function verifyAdmission(tx: Tx, admitted: SubmissionId) {
  const live = await tx.doc(LiveDoc, id);
  if (live.run?.inputs.length !== 1 || live.run.inputs[0] !== admitted) throw Error('Mixed admission');
}

// Check the worker-local seal again inside Kurowire's queue commit, including
// deliveries whose server-side authority was checked before confirmation.
export function reserved(dir: string) {
  try {
    readFileSync(join(dir, 'manolo-dm.seal'));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

// Install alongside NOTE_LOCK (the always-on kind hooks, not the conditional
// grid desk). Once exposed to external input this session stays tool-free, even
// through worker restart, unlink, policy removal or a later owner revocation.
export function dmFence(host: PluginHost) {
  const isolated: RunSettings = {
    retry: { enabled: false, maxRetries: 0 },
    stream: { maxRetries: 0 },
    restartLimit: 1,
    afterFailedRun: 'withdraw',
    compaction: { enabled: false },
  };
  let path: string,
    sealed = false,
    restrict: () => void;
  contribute(host, kurowirePlugin.id('dm-worker'), (self) => {
    path = join(self.registry(WorkerRuntime).value.dir, 'manolo-dm.seal');
    sealed = reserved(self.registry(WorkerRuntime).value.dir);
    const settings = self.writable<RunSettings>(sealed ? isolated : {});
    self.contribute(HarnessSettings, settings);
    restrict = () => settings.set(isolated);
  });
  host.serve(
    DMFence,
    ({ session }, _p, _a, self) => {
      const runtime = self.registry(WorkerRuntime),
        harness = self.registry(SessionHarness);
      const settings = self.registry(HarnessSettings);
      const main = self.registry(SessionSettings);
      const check = () => {
        const policy = settings.value;
        if (
          policy.retry?.maxRetries !== 0 ||
          policy.retry?.enabled !== false ||
          policy.stream?.maxRetries !== 0 ||
          policy.restartLimit !== 1 ||
          policy.afterFailedRun !== 'withdraw' ||
          policy.compaction?.enabled !== false ||
          !sealed ||
          runtime.value.session !== session ||
          readFileSync(path, 'utf8') !== 'sealed'
        )
          throw Error('Channel unsealed');
      };
      return {
        // Match pinned SessionControl.send's author-scoped request keys for
        // native Kurowire messages, with the seal check inside the same commit.
        native: async ({ author, requestId, text, whenBusy }, ctx) => {
          if (author.kind !== 'agent' && author.kind !== 'plugin') throw Error('Unsupported sender');
          const key = author.kind === 'agent' ? `agent:${author.session}` : `plugin:${author.plugin}`;
          const open = await until(harness, (value) => !!value, ctx);
          if (!open || open.closing) throw Error('Worker unavailable');
          await open.ready(ctx);
          const known = await until(main, (value) => value !== undefined, ctx);
          if (!known?.known || known.ended) throw Error('Session ended');
          const target = await open.durable.conversation(conversationId(known.main), ctx);
          if (!target) throw Error('No main conversation');
          await open.durable.commit(async (tx) => {
            const current = main.value;
            if (sealed || !path || reserved(runtime.value.dir)) throw Error('Private channel');
            if (
              runtime.value.session !== session ||
              open.closing ||
              !current?.known ||
              current.ended ||
              current.main !== known.main
            )
              throw Error('Session changed');
            await target.admit(tx, {
              ...inputDraft(author, text, []),
              requestId: `inputs:${key}:${requestId}`,
              whenBusy,
            });
          }, ctx);
          return null;
        },
        seal: async (_, ctx) => {
          if (runtime.value.session !== session || !path) throw Error('Wrong worker');
          const open = harness.value;
          if (!open) throw Error('Worker unavailable');
          await open.durable.commit(async () => {
            writeFileSync(path, 'sealed', { mode: 0o600, flush: true });
            sealed = true;
            restrict();
          }, ctx);
          return null;
        },
        ready: async ({ cursor, requireSeal }, ctx) => {
          const open = await until(harness, (value) => !!value, ctx);
          if (!open) return false;
          await open.ready(ctx);
          if (requireSeal) check();
          return open.durable.commit((tx) => clean(tx, cursor), ctx);
        },
        // SessionControl.send only offers steer/followUp. Use the same public
        // worker transaction API as Kurowire's queue, with strict busy rejection.
        submit: async ({ requestId, name, cursor, text }, ctx) => {
          const open = harness.value;
          if (!open) throw Error('Channel missing');
          await open.ready(ctx);
          const conversation = await open.durable.conversation(id, ctx);
          if (!conversation) throw Error('Channel missing');
          await open.durable.commit(async (tx) => {
            check();
            if (!(await clean(tx, cursor)) || (await tx.submissionByRequest(id, requestId)))
              throw Error('Channel changed');
            const author = { kind: 'plugin', plugin: kurowirePlugin.name, name } as const;
            const admitted = await conversation.admit(tx, {
              ...inputDraft(author, text, []),
              requestId,
              whenBusy: 'reject',
              onAbort: 'withdraw',
            });
            await verifyAdmission(tx, admitted);
          }, ctx);
          return null;
        },
        settled: async ({ requestId, name, cursor }, ctx) => {
          const open = harness.value;
          if (!open) throw Error('Channel missing');
          return open.durable.commit(async (tx) => {
            check();
            const receipt = await tx.submissionByRequest(id, requestId);
            if (receipt?.type !== 'input' || receipt.status !== 'done' || !(await clean(tx, receipt.answer)))
              throw Error('Unconfirmed reply');
            const page = await tx.scanEntries({ conversationId: id, order: 'descending' }, 128);
            const fresh = page.items.filter((e) => e.id > cursor);
            const authors = fresh.map(inputAuthor).filter((a) => a !== undefined);
            const [who] = authors;
            if (
              fresh.at(-1)?.id !== receipt.entry ||
              authors.length !== 1 ||
              who?.kind !== 'plugin' ||
              who.plugin !== kurowirePlugin.name ||
              who.name !== name
            )
              throw Error('Ambiguous reply');
            return receipt.answer;
          }, ctx);
        },
      };
    },
    { admit: (_, p) => constant(p.kind === 'server' ? allow({}) : deny('Server only')) },
  );
  return hook(ToolTask, {
    beforeTool: async () => (sealed || !path ? { block: 'Private channel: tools disabled' } : undefined),
  });
}
