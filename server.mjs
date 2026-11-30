import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCatalog } from './catalog.mjs';
import {removeIdentity} from './identity-management.mjs';
import {OfficialLogin} from './official-login.mjs';
import {OfficialUsage} from './official-usage.mjs';
import { BridgeClient } from './bridge-client.mjs';
import { SwitchCoordinator } from './switch-coordinator.mjs';
import { existsSync } from 'node:fs';
import permissionControl from './execution-policy.cjs';
import {ToolHealth} from './tool-health.mjs';
import {BrowserHealth} from './browser-health.mjs';
import {inspectDesktopBrowser} from './desktop-browser-health.mjs';
import {TerminalSwitch} from './terminal-switch.mjs';
import {ComputeUseHealth} from './compute-use-health.mjs';
import {ContextHandoff} from './context-handoff.mjs';
import {EncryptedHistoryIndex} from './encrypted-history.mjs';
import {addApiIdentity} from './api-identities.mjs';
import {hasPanelAccess,isPanelJsonRequest,readJsonBody,readRequestBody,writeJson} from './panel-http.mjs';

const root = dirname(fileURLToPath(import.meta.url));
export function panelServer({ codexDirectory, switcherDirectory, originalCodexExe, officialUsageOptions, apiIdentityOptions, bridge:providedBridge, accessToken=randomBytes(32).toString('hex') }) {
  const login=new OfficialLogin(codexDirectory,originalCodexExe);
  const usage=new OfficialUsage(codexDirectory,officialUsageOptions);
  const bridge = providedBridge || new BridgeClient(codexDirectory);
  const toolHealth=new ToolHealth(bridge);
  const browserHealth=new BrowserHealth(bridge,{desktopHealth:inspectDesktopBrowser});
  const computeUseHealth=new ComputeUseHealth(bridge);
  const encryptedHistory=new EncryptedHistoryIndex(codexDirectory);
  let executionPolicy;
  const permissionStore=()=>executionPolicy??=new permissionControl.ExecutionPolicy(codexDirectory);
  async function permissionsView(){
    const saved=permissionStore().read();let runtimeSupported=false;let observedThreads=[];
    if((await bridge.connect()).connected){try{const live=await bridge.call('bridge/permissions/read',{},2000);runtimeSupported=live.supported===true&&live.revision===saved.revision;observedThreads=live.observedThreads??[];}catch{}}
    return {...saved,runtimeSupported,observedThreads,effectiveFrom:'next-turn'};
  }
  let coordinator=existsSync(join(codexDirectory,'session-identities','panel-bindings.sqlite'))?new SwitchCoordinator(codexDirectory,bridge):null;
  const terminalSwitch=new TerminalSwitch(bridge,()=>coordinator);
  const contextHandoff=new ContextHandoff(codexDirectory,bridge,()=>coordinator);
  const observed=new Map();
  let writes=Promise.resolve();
  const exclusive=operation=>{const next=writes.then(operation);writes=next.catch(()=>{});return next;};
  const files = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/identity-status.js', ['identity-status.js', 'text/javascript; charset=utf-8']],
    ['/encrypted-history.js', ['encrypted-history.js', 'text/javascript; charset=utf-8']],
    ['/recovery-controls.js', ['recovery-controls.js', 'text/javascript; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
    ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ]);
  const server = createServer(async (req, res) => {
    const address = res.socket.localAddress;
    const host = `127.0.0.1:${res.socket.localPort}`;
    if (req.headers.host !== host || address !== '127.0.0.1') { res.writeHead(403); res.end(); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const json = (status, data) => writeJson(res,status,data);
    if(req.url?.startsWith('/api/')){
      if(!hasPanelAccess(req,accessToken)){json(401,{error:'面板访问未授权'});return;}
    }
    try {
      if(['/api/context-handoff/prepare','/api/context-handoff/confirm'].includes(req.url)){
        if(req.method!=='POST'){json(405,{error:'请使用面板交接操作。'});return;}
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        try{const input=await readJsonBody(req,150000);json(200,await exclusive(()=>req.url.endsWith('/prepare')?contextHandoff.prepare(input):contextHandoff.confirm(input)))}catch(error){json(error.statusCode===413?413:409,{error:error.message})}return;
      }
      if(req.url==='/api/encrypted-history/rescan'){
        if(req.method!=='POST'){json(405,{error:'请使用面板重新检查。'});return;}
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        const input=await readJsonBody(req,4096),catalog=readCatalog(codexDirectory,switcherDirectory);
        if(!catalog.sessions.some(s=>s.id===input.threadId)){json(400,{error:'无效的会话'});return;}
        encryptedHistory.schedule(catalog.sessions);encryptedHistory.rescan(input.threadId);
        json(202,encryptedHistory.view(input.threadId));return;
      }
      if(req.url==='/api/identities/add-api'){
        if(req.method!=='POST'){json(405,{error:'请使用面板添加 API 身份。'});return;}
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        let input;try{input=await readJsonBody(req,16384)}catch(error){if(error.statusCode===413){json(413,{error:error.message});return;}json(400,{error:'请求格式无效'});return;}
        try{json(201,await exclusive(()=>addApiIdentity(codexDirectory,input,apiIdentityOptions)))}catch(error){json(400,{error:error.message})}return;
      }
      if(req.method==='POST'&&['/api/switch-terminals/prepare','/api/switch-terminals/confirm'].includes(req.url)){
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        try{const input=await readJsonBody(req,4096);json(200,await exclusive(()=>req.url.endsWith('/prepare')?terminalSwitch.prepare(input):terminalSwitch.confirm(input)))}catch(error){json(error.statusCode===413?413:409,{error:error.message})}return;
      }
      if(req.url?.startsWith('/api/tools/')||req.url?.startsWith('/api/browser/')){
        if(req.method!=='POST'){json(405,{error:'请使用面板操作'});return;}
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        const input=await readJsonBody(req,4096);
        if(req.url==='/api/browser/diagnose'){json(200,await browserHealth.diagnose(input.threadId));return;}
        if(req.url==='/api/browser/recover'){
          try{json(200,await exclusive(()=>browserHealth.recover(input)));}catch(error){json(409,{error:error.message});}return;
        }
        if(req.url==='/api/browser/register'){
          try{json(200,await exclusive(()=>browserHealth.recover({...input,register:true})));}catch(error){json(409,{error:error.message});}return;
        }
        if(req.url==='/api/tools/diagnose'){json(200,await toolHealth.diagnose(input.threadId));return;}
        if(req.url==='/api/tools/recover'){
          try{json(200,await exclusive(()=>toolHealth.recover(input)));}catch(error){json(409,{error:error.message});}return;
        }
        if(req.url==='/api/tools/compute-use/diagnose'){json(200,await computeUseHealth.diagnose(input.threadId));return;}
        if(req.url==='/api/tools/compute-use/recover'){
          try{json(200,await exclusive(()=>computeUseHealth.recover(input)));}catch(error){json(409,{error:error.message});}return;
        }
        json(404,{error:'未知操作'});return;
      }
      if(req.url==='/api/permissions'&&req.method==='GET'){json(200,await permissionsView());return;}
      if(req.url==='/api/permissions'&&req.method==='POST'){
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        const input=await readJsonBody(req,4096);
        try{
          await exclusive(async()=>{
            if((await bridge.connect()).connected){
              const live=await bridge.call('bridge/permissions/read',{},2000).catch(()=>null);
              if(live?.supported){const result=await bridge.call('configRequirements/read',{},2000);permissionControl.assertAllowed(input.mode,result.requirements);}
            }
            return permissionStore().set(input);
          });
          json(200,await permissionsView());
        }catch(error){json(409,{error:error.message});}
        return;
      }
      if(req.url==='/api/official-login'&&req.method==='GET'){json(200,login.view());return;}
      if(req.method==='POST'&&['/api/official-login/start','/api/official-login/cancel'].includes(req.url)){
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        await readRequestBody(req,4096);
        json(200,await exclusive(()=>req.url.endsWith('/start')?login.start():login.cancel()));return;
      }
      if(req.method==='POST'&&req.url==='/api/identities/remove'){
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        const input=await readJsonBody(req,4096);
        try{
          const result=await exclusive(()=>removeIdentity(codexDirectory,readCatalog(codexDirectory,switcherDirectory),input,coordinator?.store.pendingRequests()||[],[...observed.values()].map(x=>x.identity)));
          json(200,result);
        }catch(error){json(409,{error:error.message});}
        return;
      }
      if(req.method==='POST'&&req.url==='/api/official-login/refresh'){
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        const input=await readJsonBody(req,4096);const catalog=readCatalog(codexDirectory,switcherDirectory);const identity=catalog.identities.find(x=>x.kind==='chatgpt'&&x.reauthRuntimeId===input.runtimeId&&!x.removed);
        if(!identity||!identity.available){json(409,{error:'官方身份不可用，请刷新面板后重试'});return;}
        json(200,await exclusive(()=>login.startRefresh(identity.reauthRuntimeId)));return;
      }
      if (req.method==='POST' && ['/api/switch','/api/cancel'].includes(req.url)) {
        if(!isPanelJsonRequest(req,host)){json(403,{error:'仅接受面板内操作'});return;}
        if(!(await bridge.connect()).connected){json(503,{error:'运行时桥接未接入，未更改任何会话身份。'});return;}
        const input=await readJsonBody(req,4096);
        if(!/^[a-f0-9-]{36}$/.test(input.threadId||'') || !Number.isSafeInteger(input.expectedDesiredRevision) || input.expectedDesiredRevision<0){json(400,{error:'无效的会话或版本'});return;}
        coordinator??=new SwitchCoordinator(codexDirectory,bridge);
        if(req.url==='/api/cancel'){json(200,coordinator.cancel(input.threadId,input.expectedDesiredRevision));return;}
        const result=await exclusive(async()=>{
          const catalog=readCatalog(codexDirectory,switcherDirectory);
          if(!catalog.sessions.some(x=>x.id===input.threadId)||!catalog.identities.some(x=>x.runtimeId===input.identityId&&x.available&&!x.removed))throw new Error('会话或可用身份不存在，请刷新');
          return coordinator.submit(input.threadId,input.identityId,input.expectedRevision,input.expectedDesiredRevision);
        });
        json(202,result);return;
      }
      if (req.method !== 'GET') {
        json(503, { error: '运行时桥接未接入，未更改任何会话身份。' });
        return;
      }
      if(['/api/official-usage','/api/official-usage?refresh=1'].includes(req.url)){
        json(200,{identities:usage.snapshot(readCatalog(codexDirectory,switcherDirectory).identities,{refresh:req.url.endsWith('?refresh=1')})});return;
      }
      if (req.url === '/api/state') {
        const state = readCatalog(codexDirectory, switcherDirectory);
        encryptedHistory.schedule(state.sessions);
        state.runtime = await bridge.connect();
        for(const session of state.sessions){
          const cached=observed.get(session.id);
          if(state.runtime.connected && cached?.pid===state.runtime.pid && cached.identity.revision===session.identityRevision){session.identityId=cached.identity.identityId;session.identityState=cached.identity.verified?'verified':cached.identity.identityId?'configured':'unbound';}
          session.queue=coordinator?.view(session.id)||null;
          session.encryptedHistory=encryptedHistory.view(session.id);
        }
        json(200, state);
        return;
      }
      if (req.url?.startsWith('/api/identity?')) {
        const threadId = new URL(req.url, `http://${host}`).searchParams.get('threadId');
        if (!threadId || !/^[a-f0-9-]{36}$/.test(threadId)) { json(400, {error:'无效的会话 ID'}); return; }
        if (!(await bridge.connect()).connected) { json(503,{error:bridge.status().reason}); return; }
        const identity=await bridge.call('thread/identity/read', {threadId});
        observed.set(threadId,{pid:bridge.status().pid,identity});
        json(200,{...identity,queue:coordinator?.view(threadId)||null});
        return;
      }
      const asset = files.get(req.url);
      if (!asset) { json(404, { error: 'Not found' }); return; }
      const bytes = await readFile(join(root, 'public', asset[0]));
      res.writeHead(200, { 'Content-Type': asset[1] }); res.end(bytes);
    } catch(error) {
      json(error.statusCode||500, { error: error instanceof SyntaxError?'请求格式无效':String(error.message || '身份操作失败') });
    }
  });
  server.on('close',()=>{encryptedHistory.close();usage.close();coordinator?.close();bridge.close();executionPolicy?.close();void login.cancel().catch(()=>{});});
  Object.defineProperty(server,'identityAccessToken',{value:accessToken});
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const codexDirectory = process.env.CODEX_HOME || join(homedir(), '.codex');
  const port=Number(process.env.IDENTITY_PANEL_PORT || 18189);
  let accessToken;
  try{
    const saved=JSON.parse(await readFile(join(codexDirectory,'session-identities',`panel-access-${port}.json`),'utf8'));
    if(saved.port===port && typeof saved.token==='string' && /^[a-f0-9]{64}$/.test(saved.token))accessToken=saved.token;
  }catch{}
  let originalCodexExe;try{originalCodexExe=JSON.parse(await readFile(join(root,'runtime-config.json'),'utf8')).originalCodexExe;}catch{}
  const server = panelServer({ codexDirectory, accessToken, originalCodexExe, switcherDirectory: process.env.CODEX_IDENTITY_SWITCHER_HOME || join(codexDirectory, 'identity-switcher') });
  server.listen(port, '127.0.0.1', async () => {
    const directory=join(codexDirectory,'session-identities');await mkdir(directory,{recursive:true});
    await writeFile(join(directory,`panel-access-${server.address().port}.json`),JSON.stringify({port:server.address().port,token:server.identityAccessToken,pid:process.pid}),{mode:0o600});
    console.log(`Identity panel: http://127.0.0.1:${server.address().port}`);
  });
  server.on('error', error => { console.error(`Panel could not start: ${error.code}`); process.exitCode = 1; });
}
