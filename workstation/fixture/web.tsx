import { defineFacet, plugin, PI_WORKSPACE, Translations } from '@earendil-works/pi-roam/v1';
import { appView, useWorkspace, useAction, useLinks } from '@earendil-works/pi-roam/v1/web';
import { useSessionModels } from '@earendil-works/pi-roam/v1/web/providers';
import { useState } from 'react';
const fixture = plugin('manolo.workstation');
const messages = fixture.messages({en:{setup:'Setup'}});
export default defineFacet((_host,self)=>{
  self.contribute(Translations,messages.translations);
  appView(self,{id:fixture.app('setup'),title:messages.message('setup'),component:Setup,icon:()=> <svg/>});
});
const empty = ['info'] as const;
function Setup() {
  const [project,setProject] = useState(null);
  const [result,setResult] = useState(null);
  const [cluster,setCluster] = useState(null);
  const [key,setKey] = useState('');
  const root = useWorkspace(PI_WORKSPACE,empty);
  const rootHeld = root.kind === 'ready' ? root.held : undefined;
  const rootAction = useAction(rootHeld);
  const rootMake = rootHeld?.can.make;
  const models = useSessionModels(rootHeld?.data.info.workspace,'new');
  const links = useLinks();
  const provider = models.rows?.[0]?.provider;

  const ws = useWorkspace(project?.workspace ?? PI_WORKSPACE,empty);
  const wsHeld = ws.kind === 'ready' ? ws.held : undefined;
  const wsAction = useAction(wsHeld);
  const wsMake = wsHeld?.can.make;

  const setupProject = () => rootAction.run(async ctx=>{
    try {
      const {thing:machine} = await rootMake.makeThing({kind:'pi.ssh.host',name:'Disposable SSH',input:{
        address:{host:'127.0.0.1',user:'pilot',port:2222},hostKeys:[key],signIn:{kind:'system',identityFile:'/home/pilot/key'}
      }},ctx);
      const {workspace} = await rootMake.makeWorkspace({kind:'pi.coding.project',name:'Workstation Docs',
        input:{machine,folder:'/work',model:{provider,model:'scripted',thinking:'off'}}},ctx);
      setProject({workspace,machine,folder:'/work'});
    } catch(e) { setProject({error:String(e)}); }
  });
  const makeSession = () => wsAction.run(async ctx=>{
    try {
      const {workspace:session} = await wsMake.makeWorkspace({kind:'pi.sessions.session',name:'Docs',input:{}},ctx);
      const url = links.href({kind:'workspace',workspace:session},{kind:'app',app:'pi.coding.app'});
      setResult({...project,session,url});
    } catch(e) { setResult({error:String(e)}); }
  });
  const makeCluster = () => rootAction.run(async ctx=>{
    try {
      const {workspace:session} = await rootMake.makeWorkspace({kind:'pi.sessions.session',name:'Cluster work',
        input:{model:{provider,model:'scripted',thinking:'off'},location:null}},ctx);
      const url = links.href({kind:'workspace',workspace:session},{kind:'app',app:'pi.coding.app'});
      setCluster({session,url});
    } catch(e) { setCluster({error:String(e)}); }
  });
  return <div>
    <input aria-label="Host key" value={key} onChange={e=>setKey(e.target.value)}/>
    <button disabled={!rootMake || !provider || rootAction.pending} onClick={setupProject}>Project</button>
    <button disabled={!project?.workspace || !wsMake || wsAction.pending} onClick={makeSession}>Workstation session</button>
    <button disabled={!rootMake || !provider || rootAction.pending} onClick={makeCluster}>Cluster session</button>
    <div>{JSON.stringify([root.kind,!!rootMake,!!wsMake,models]).slice(0,320)}</div>
    <pre id="project">{JSON.stringify(project)}</pre>
    <pre id="result">{JSON.stringify(result)}</pre>
    <pre id="cluster">{JSON.stringify(cluster)}</pre>
  </div>;
}
