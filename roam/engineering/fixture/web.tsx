import { defineFacet, plugin, PI_WORKSPACE, Translations } from '@earendil-works/pi-roam/v1';
import { AgentConversation } from '@earendil-works/pi-roam/v1/sessions';
import { ThisDevice } from '@earendil-works/pi-roam/v1/environments';
import { useMainConversation } from '@earendil-works/pi-roam/v1/web/sessions';
import { appView, useWorkspace, useAction, useLinks, useHeld, useThings } from '@earendil-works/pi-roam/v1/web';
import { useSessionModels } from '@earendil-works/pi-roam/v1/web/providers';
import { useState } from 'react';
const fixture = plugin('manolo.fixture');
const messages = fixture.messages({ en: { setup: 'Setup' } });
export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  appView(self, {
    id: fixture.app('setup'),
    title: messages.message('setup'),
    component: Setup,
    icon: () => <svg />,
  });
});
const info = ['info'] as const;
const read = ['view'] as const;
function Observe({ session }) {
  const main = useMainConversation(session);
  const held = useHeld(
    AgentConversation,
    main.kind === 'ready' ? { session, conversation: main.main } : undefined,
    read,
  );
  const local = useThings(session, { kind: ThisDevice });
  if (held.kind !== 'ready' || !held.held.data.view || local.kind !== 'ready') return null;
  const view = held.held.data.view;
  const run = view.docs['pi.live']?.run;
  return (
    <pre id="observation">
      {JSON.stringify({
        main: main.main,
        local: local.rows.length,
        run,
        entries: view.entries.map((e) => [e.id, e.kind, e.byTaskId]),
      })}
    </pre>
  );
}
function Setup() {
  const session = sessionStorage.getItem('fixture');
  return session ? <Observe session={session} /> : <Create />;
}
function Create() {
  const [project, setProject] = useState(null);
  const [result, setResult] = useState(null);
  const [key, setKey] = useState('');
  const hold = useWorkspace(project?.workspace ?? PI_WORKSPACE, info);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const local = useThings(project?.workspace ?? PI_WORKSPACE, { kind: ThisDevice });
  const models = useSessionModels(held?.data.info.workspace, 'new');
  const links = useLinks();
  const provider = models.kind === 'ready' ? models.rows[0]?.provider : undefined;
  const make = held?.can.make;
  const setup = () =>
    action.run(async (ctx) => {
      try {
        if (!project) {
          const { thing: machine } = await make.makeThing(
            {
              kind: 'pi.ssh.host',
              name: 'Disposable SSH',
              input: {
                address: { host: '127.0.0.1', user: 'pilot', port: 2222 },
                hostKeys: [key],
                signIn: { kind: 'system', identityFile: '/home/pilot/key' },
              },
            },
            ctx,
          );
          const folder = '/work';
          const { workspace } = await make.makeWorkspace(
            {
              kind: 'pi.coding.project',
              name: 'Engineering',
              input: { machine, folder, model: { provider, model: 'scripted', thinking: 'off' } },
            },
            ctx,
          );
          setProject({ workspace, machine, folder });
        } else {
          // Disable the inherited home machine at this Project before its agent is created.
          await held.can.hide.hideThing({ thing: local.rows[0].thing, shown: false }, ctx);
          const { workspace: session } = await make.makeWorkspace(
            { kind: 'pi.sessions.session', name: 'Repair', input: {} },
            ctx,
          );
          const url = links.href({ kind: 'workspace', workspace: session }, { kind: 'app', app: 'pi.coding.app' });
          setResult({ ...project, session, url });
        }
      } catch (e) {
        setResult({ error: String(e) });
      }
    });
  return (
    <div>
      <input aria-label="Host key" value={key} onChange={(e) => setKey(e.target.value)} />
      <button disabled={!make || !provider || action.pending || !local.rows?.length} onClick={setup}>
        {project ? 'Session' : 'Project'}
      </button>
      <pre id="result">{JSON.stringify(result)}</pre>
    </div>
  );
}
