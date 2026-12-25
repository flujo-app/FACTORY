import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Factory, FactoryWorkflow, FactoryWorkflowSupervisor, runVerification, createWorkflowClient, createWorkflowComparison, summarizeWorkflowComparison, captureGitSource } from '../src/public-sdk.mjs';
import { startCloudLiteCoordinator } from '../src/cloud-lite/server.mjs';
import { FactoryControl } from '../src/control.mjs';
import { assertCheckoutSource } from '../src/workflows/source.mjs';
import { callWorkflowTool } from '../src/workflows/tools.mjs';
import { captureWorkspace } from '../src/workflows/workspace.mjs';
import { tempDir } from './support/temp-dir.mjs';

// Keep generated evidence for the invoking harness; cleanup is performed through FLUJO Bash MCP.
function fixture() {
  const root = tempDir('factory-workflow-'), cwd = join(root,'source'); mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding:'utf8', windowsHide: true }).trim();
  git('init'); git('config','user.email','workflow-test@example.invalid'); git('config','user.name','Workflow test');
  writeFileSync(join(cwd,'check.mjs'), "console.log('TAP version 13\\nok 1 - actual behavior\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n# cancelled 0');\n");
  git('add','.'); git('commit','-m','Frozen verifier fixture');
  const source = { repository:'example/repository', baseline:git('rev-parse','HEAD'), commit:git('rev-parse','HEAD'), tree:git('rev-parse','HEAD^{tree}') };
  const database = join(root,'control.sqlite'); new Factory(database).createSwarm({ mission:'Verify original behavior', agents:[{id:'builder'},{id:'reviewer',role:'verifier'}] });
  const workflow = new FactoryWorkflow(database);
  const artifact = captureGitSource(workflow.artifacts,cwd,{repository:source.repository,baseline:source.baseline}).artifact;
  const task = { taskId:'repair', projectId:'repo', branch:'codex/repair', problem:'Preserve behavior', acceptance:'Independent review and actual check', baseline:source.baseline,
    assignee:'builder', reviewerId:'reviewer', gates:[{id:'tests',command:'$node',args:['check.mjs'],adapter:'node-tap',scope:'development'}] };
  const submission = { submissionId:'candidate-one', source, artifacts:[artifact], summary:'Frozen source' };
  return { root,cwd,database,workflow,task,submission };
}

test('portable source rejects export omissions and substitutions and preserves long nested paths', t => {
  const f=fixture(); t.after(()=>f.workflow.close());
  const git=(...args)=>execFileSync('git',args,{cwd:f.cwd,encoding:'utf8',windowsHide:true}).trim();
  const capture=()=>captureGitSource(f.workflow.artifacts,f.cwd,{repository:'example/repository',baseline:f.submission.source.baseline});
  writeFileSync(join(f.cwd,'.gitattributes'),'check.mjs export-ignore\n');
  git('add','.');git('commit','-m','Omitted tracked input');
  assert.throws(capture,/omits tracked Git blobs/);
  writeFileSync(join(f.cwd,'.gitattributes'),'check.mjs export-subst\n');
  writeFileSync(join(f.cwd,'check.mjs'),'// $Format:%H$\n');
  git('add','.');git('commit','-m','Rewritten tracked input');
  assert.throws(capture,/differs from tracked Git blobs/);
  writeFileSync(join(f.cwd,'.gitattributes'),'');
  // Multi-component long names force Git's PAX metadata without exceeding a
  // filesystem component's size limit.
  const nested=join(f.cwd,'a'.repeat(60),'b'.repeat(60));mkdirSync(nested,{recursive:true});
  writeFileSync(join(nested,'source.txt'),'complete source\n');
  git('-c','core.longpaths=true','add','.');git('-c','core.longpaths=true','commit','-m','Complete portable source');
  const complete=capture(); assert.ok(complete.bundle);
  git('config','tar.umask','0777');
  assert.equal(capture().artifact.ref,complete.artifact.ref,'local tar configuration cannot strip reviewed executable metadata');
  git('config','core.autocrlf','true');
  writeFileSync(join(f.cwd,'check.mjs'),'// $Format:%H$\r\n');
  assert.throws(()=>assertCheckoutSource(f.cwd,complete.source.commit),/Materialized source bytes/,'Git normalization cannot hide actual checkout byte differences');
});

test('interrupted artifact writes cannot publish or poison a content reference', () => {
  const directory=tempDir('factory-artifact-fault-');
  const module=new URL('../src/workflows/artifacts.mjs',import.meta.url).href;
  execFileSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs'; import assert from 'node:assert/strict';
    import {syncBuiltinESMExports} from 'node:module';
    const {FactoryArtifactStore,sha256}=await import(${JSON.stringify(module)});
    const store=new FactoryArtifactStore(${JSON.stringify(directory)}), bytes=Buffer.from('complete immutable artifact');
    const original=fs.writeFileSync;
    fs.writeFileSync=(fd,data)=>{original(fd,data.subarray(0,4));throw new Error('injected interrupted write');};
    syncBuiltinESMExports();
    assert.throws(()=>store.put(bytes),/injected/);
    assert.equal(fs.existsSync(store.path('sha256:'+sha256(bytes))),false);
    fs.writeFileSync=original;syncBuiltinESMExports();
    const saved=store.put(bytes);assert.deepEqual(store.get(saved.ref),bytes);
    assert.equal(fs.readdirSync(store.directory).filter(name=>name.startsWith('.pending-')).length,0);
  `],{windowsHide:true,stdio:'pipe'});
});

test('public workflow executes a frozen candidate, separates review, resumes and accepts only matching evidence', async t => {
  const f = fixture(); t.after(() => f.workflow.close());
  f.workflow.createTask(f.task); f.workflow.claim('repair','builder'); f.workflow.submit('repair','builder',f.submission);
  assert.equal(f.workflow.getTask('repair').status,'review');
  assert.throws(() => f.workflow.review('candidate-one','builder',{accepted:true,findings:[],rationale:'self approval'}), /role|reviewer/);
  assert.throws(() => f.workflow.control.reviewTask('repair','reviewer',{accepted:true,evidencePath:f.workflow.artifacts.path(f.submission.artifacts[0].ref)}), /workflow review/);
  const run = await runVerification(f.workflow,{runId:'check-one',candidateId:'candidate-one',gateId:'tests',cwd:f.cwd});
  assert.equal(run.result.outcome,'passed'); assert.equal(f.workflow.getTask('repair').status,'review');
  f.workflow.review('candidate-one','reviewer',{accepted:true,findings:[],rationale:'Original requirements covered.'});
  assert.equal(f.workflow.getTask('repair').status,'accepted');
  f.workflow.close(); f.workflow = new FactoryWorkflow(f.database);
  assert.equal(f.workflow.getTask('repair').status,'accepted');
  const knowledge = f.workflow.curateKnowledge({id:'recipe',title:'Verified recipe',content:'Use the accepted artifact',applicability:'This repository revision',candidateId:'candidate-one',sources:[{ref:f.submission.artifacts[0].ref,location:'source'}]},'reviewer');
  assert.equal(knowledge.version,1); assert.equal(f.workflow.searchKnowledge('recipe')[0].candidateId,'candidate-one');
});

test('revision rejects stale reviews and preserves original requirements and findings', t => {
  const f = fixture(); t.after(() => f.workflow.close()); f.workflow.createTask({...f.task,gates:[],verificationPolicy:{mode:'review-only',reason:'This test isolates the semantic revision loop.'}});
  f.workflow.claim('repair','builder'); f.workflow.submit('repair','builder',f.submission);
  f.workflow.review('candidate-one','reviewer',{accepted:false,findings:[{id:'edge',description:'Handle edge case',requirement:'Preserve behavior'}],rationale:'Missing edge case'});
  assert.equal(f.workflow.getTask('repair').status,'revision_required');
  f.workflow.revise('repair','builder'); f.workflow.claim('repair','builder');
  const second = f.workflow.submit('repair','builder',{...f.submission,submissionId:'candidate-two',resolvedFindings:['edge']});
  assert.equal(second.supersedes,'candidate-one');
  assert.throws(() => f.workflow.review('candidate-one','reviewer',{accepted:true,findings:[],rationale:'Late approval'}), /superseded/);
  assert.equal(f.workflow.reviewPacket('candidate-two').problem,f.task.problem);
  f.workflow.review('candidate-two','reviewer',{accepted:true,findings:[],rationale:'Edge case resolved'});
  assert.equal(f.workflow.getTask('repair').status,'accepted');
});

test('real HTTP cloud tools bind actors and refuse worker-forged validation', async t => {
  const f = fixture(); t.after(() => f.workflow.close());
  const plan = {runId:'workflow-test',app:'workflow-test',repository:'example/repository',goal:'Check workflow',machines:1,agentsPerMachine:4,workflow:'verified-v1'};
  const credentials = Object.fromEntries([0,1,2,3].map(i=>[`m0-a${i}`,`private-agent-token-${i}`]));
  const coordinator = await startCloudLiteCoordinator({database:join(f.root,'cloud.sqlite'),plan,credentials,operatorToken:'private-operator-token',auth:{accessToken:'test',chatgptAccountId:'test'},githubToken:'test',host:'127.0.0.1',port:0});
  t.after(()=>coordinator.close());
  const url = `http://127.0.0.1:${coordinator.server.address().port}`;
  const operator = createWorkflowClient({url,token:'private-operator-token',operator:true}), worker = createWorkflowClient({url,token:credentials['m0-a1']});
  await operator.createTask({...f.task,assignee:'m0-a1',reviewerId:'m0-a3'});
  await assert.rejects(worker.createTask({...f.task,taskId:'forged',assignee:'m0-a1',reviewerId:'m0-a3'}),/role/);
  const bytes = Buffer.alloc(300000, 71), uploaded = await worker.upload(bytes);
  assert.deepEqual(await operator.download(uploaded.ref),bytes);
  await worker.call('factory_workflow',{action:'claim',taskId:'repair'});
  await worker.call('factory_workflow',{action:'submit',taskId:'repair',input:{...f.submission,artifacts:[{...uploaded,name:'candidate',kind:'source'}]}});
  const forged = await fetch(url+'/operator/workflow/verification',{method:'POST',headers:{Authorization:`Bearer ${credentials['m0-a1']}`,'Content-Type':'application/json'},body:JSON.stringify({candidateId:'candidate-one',gateId:'tests',result:{outcome:'passed'}})});
  assert.equal(forged.status,404); assert.equal((await operator.task('repair')).status,'review');
  const events = await worker.events({after:0,limit:1}); assert.ok(events.sequence>0); assert.match(events.cursor,/^wf1:/);
  await operator.pauseTask('repair'); assert.equal((await operator.task('repair')).status,'paused');
  await operator.pauseTask('repair',false); assert.equal((await operator.task('repair')).status,'review');
});

test('supervisor retrieves source and runs a real gate for a remote candidate without model calls', async t => {
  const f=fixture(); t.after(()=>f.workflow.close());
  const plan={runId:'service-test',app:'service-test',repository:'example/repository',goal:'Verify remotely',machines:1,agentsPerMachine:3,workflow:'verified-v1'};
  const credentials={'m0-a0':'lead-token','m0-a1':'builder-token','m0-a2':'reviewer-token'};
  const coordinator=await startCloudLiteCoordinator({database:join(f.root,'service-board.sqlite'),plan,credentials,operatorToken:'operator-token',auth:{accessToken:'test',chatgptAccountId:'test'},githubToken:'test',host:'127.0.0.1',port:0}); t.after(()=>coordinator.close());
  const url=`http://127.0.0.1:${coordinator.server.address().port}`;
  const operator=createWorkflowClient({url,token:'operator-token',operator:true}),worker=createWorkflowClient({url,token:'builder-token'}),reviewer=createWorkflowClient({url,token:'reviewer-token'});
  await operator.createTask({...f.task,assignee:'m0-a1',reviewerId:'m0-a2'});
  for(const artifact of f.submission.artifacts) await worker.upload(f.workflow.artifacts.get(artifact.ref));
  await worker.call('factory_workflow',{action:'claim',taskId:'repair'});
  await worker.call('factory_workflow',{action:'submit',taskId:'repair',input:f.submission});
  const supervisor=new FactoryWorkflowSupervisor({client:operator,directory:join(f.root,'verifier-service'),repositories:{'example/repository':f.cwd}});
  const runs=await supervisor.drain(); assert.equal(runs.length,1); assert.equal(runs[0].result.outcome,'passed');
  assert.equal((await operator.task('repair')).status,'review');
  await reviewer.call('factory_workflow',{action:'review',candidateId:'candidate-one',input:{accepted:true,findings:[],rationale:'Frozen requirements met'}});
  assert.equal((await operator.task('repair')).status,'accepted');
  assert.deepEqual(await supervisor.drain(),[]);
});

test('comparison keeps all inputs matched, isolates arms and counts interrupted work separately', () => {
  const rev='a'.repeat(40),sha='b'.repeat(64);
  const plan=createWorkflowComparison({id:'matched-test',baseline:{revision:rev,bundleSha256:sha},improved:{revision:'c'.repeat(40),bundleSha256:'d'.repeat(64)},task:{repository:'example/repo',revision:rev,goal:'Repair behavior',acceptance:'Same criteria'},armRepositories:{baseline:'example/arm-baseline',improved:'example/arm-improved'},model:'gpt-6-luna',validationPolicy:'Local only',evaluatorRevision:rev});
  assert.equal(plan.arms[0].plan.workflow,undefined); assert.equal(plan.arms[1].plan.workflow,'verified-v1');
  assert.notEqual(plan.arms[0].namespace,plan.arms[1].namespace);
  assert.equal(plan.arms[0].plan.repositoryRevision,plan.arms[1].plan.repositoryRevision);
  const report=summarizeWorkflowComparison(plan,[{arm:'baseline',taskId:'mission',outcome:'interrupted'},{arm:'improved',taskId:'mission',outcome:'pending'}]);
  assert.equal(report.results.baseline.failed,0); assert.equal(report.results.baseline.interrupted,1); assert.equal(report.results.baseline.providerCost,null);
});

// A board with a lead and two builders, and the real operator client talking to it without HTTP in between.
function remoteBoard() {
  const root=tempDir('factory-verifier-'),source=join(root,'work');mkdirSync(source);
  const database=join(root,'board','control.sqlite'),control=new FactoryControl(database);
  control.initializeSwarm({mission:'Verify remotely',budgetCents:0,maxCells:12,maxDepth:3},[
    ['lead','root','coordinator'],['builder','lead','developer'],['second','lead','developer'],['reviewer','lead','verifier'],
  ].map(([cellId,parentId,role])=>({cellId,parentId,role,budgetCents:0,purpose:'Work'})));
  const workflow=new FactoryWorkflow(database,{control});
  const client=createWorkflowClient({url:'http://board.test',token:'operator-token',operator:true,fetch:async(url,{body})=>{
    const input=JSON.parse(body);
    try{return Response.json(url.endsWith('/verification')?workflow.recordVerification(input.candidateId,input.gateId,input.result):callWorkflowTool(workflow,'root',input.name,input.arguments,{supervisor:true}));}
    catch(error){return Response.json({error:error.message},{status:400});}
  }});
  const create=task=>workflow.createTask({problem:'Build it',acceptance:'It works',assignee:'builder',reviewerId:'reviewer',...(task.verificationPolicy?{}:{gates:[nodeGate('process.exit(0)')]}),...task});
  const handIn=(taskId,files={'work.txt':'done'})=>{
    const actor=workflow.getTask(taskId).assignee;workflow.claim(taskId,actor);
    for(const [name,content] of Object.entries(files))writeFileSync(join(source,name),content);
    const frozen=captureWorkspace(workflow.artifacts,source);
    return workflow.submit(taskId,actor,{submissionId:taskId+'-v1',source:frozen.source,artifacts:frozen.artifacts,summary:'Done'});
  };
  const supervisor=(options={})=>new FactoryWorkflowSupervisor({client,directory:join(root,'service'),...options});
  return {root,control,workflow,client,create,handIn,supervisor};
}
const nodeGate=(code,more={})=>({id:'check',command:'$node',args:['-e',code],adapter:'exit-code',scope:'development',...more});
const byReview={mode:'review-only',reason:'Judged by its reviewer.'};

test('the verifier service checks a task as it was given out: checklist, release list, new owner, parent and planned part', async t => {
  const cases={
    'a checklist':b=>b.create({taskId:'job',checklist:['one','two']}),
    'a release list':b=>b.create({taskId:'job',maxTaskMinutes:60,releaseTo:['second']}),
    'another owner':b=>{
      b.create({taskId:'job',maxTaskMinutes:60});b.workflow.enforceLimits({now:Date.now()+61*60000});
      assert.notEqual(b.workflow.getTask('job').assignee,'builder','the limit moved the task');
    },
    'a parent with a checklist':b=>{
      b.create({taskId:'whole',assignee:'lead',verificationPolicy:byReview,checklist:['all']});
      b.create({taskId:'job',parentTask:'whole'});
    },
    'a planned part':b=>{
      b.create({taskId:'whole',assignee:'lead',verificationPolicy:byReview});
      b.workflow.planParts({parentTask:'whole',finalCheck:false,parts:['one','two'].map(id=>({id,title:id,problem:`Build ${id}`,acceptance:'It works',test:'Run it',gates:[nodeGate('process.exit(0)')]}))},'lead');
      return 'whole.one';
    },
  };
  for(const [name,prepare] of Object.entries(cases))await t.test(name,async()=>{
    const b=remoteBoard();
    try{
      const prepared=prepare(b);b.handIn(typeof prepared==='string'?prepared:'job');
      const runs=await b.supervisor().drain();
      assert.deepEqual(runs.map(run=>[run.status,run.result?.outcome,run.reason]),[['completed','passed',undefined]]);
      assert.equal(b.workflow.listTasks().find(task=>task.candidate).verifications[0].outcome,'passed','the board has the result');
    }finally{b.control.close();}
  });
});

test('the verifier service runs the tests a task has now, also for a hand-in that already failed the earlier ones', async t => {
  const b=remoteBoard();t.after(()=>b.control.close());
  b.create({taskId:'job',gates:[nodeGate('process.exit(1)')]});b.handIn('job');
  assert.equal((await b.supervisor().drain())[0].result.outcome,'failed');
  b.workflow.changeTask('job',{problem:'Something else'},'root',{supervisor:true});
  b.workflow.changeTask('job',{problem:'Build it',gates:[nodeGate('process.exit(0)'),{...nodeGate('process.exit(0)'),id:'second'}]},'root',{supervisor:true});
  assert.deepEqual((await b.supervisor().drain()).map(run=>[run.result?.outcome,run.reason]),[['passed',undefined],['passed',undefined]]);
  assert.deepEqual(await b.supervisor().drain(),[],'each test ran once');
  assert.equal(b.workflow.review('job-v1','reviewer',{accepted:true,rationale:'Good.'}).status,'accepted');
});

test('the verifier service recovers from a copy that stopped halfway', async t => {
  const b=remoteBoard();t.after(()=>b.control.close());
  b.create({taskId:'job'});b.handIn('job',{'a.txt':'a','b.txt':'b','c.txt':'c'});
  const open=fs.openSync;
  fs.openSync=(path,flags,...rest)=>{if(flags==='wx'&&String(path).endsWith('b.txt'))throw Object.assign(new Error('ENOSPC: injected full disk'),{code:'ENOSPC'});return open(path,flags,...rest);};
  syncBuiltinESMExports();
  let first;try{first=await b.supervisor().drain();}finally{fs.openSync=open;syncBuiltinESMExports();}
  assert.match(first[0].reason,/injected full disk/);
  const second=await b.supervisor().drain();
  assert.equal(second[0].result?.outcome,'passed',second[0].reason);
});

test('the verifier service tries a check again by itself after a lost connection', async t => {
  const b=remoteBoard();t.after(()=>b.control.close());
  b.create({taskId:'job'});b.handIn('job');
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let lost=0,looks=0;const events=[],{download,tasks}=b.client;
  // No event ever arrives: a lost download changes nothing on the board.
  async function* quiet(){for(let page=0;page<12;page++){t.mock.timers.tick(1000);yield{events:[]};if(page===2)assert.equal(looks,1,'it waits before it tries again');}}
  const client={...b.client,subscribe:quiet,tasks:()=>{looks++;return tasks();},download:ref=>{if(!lost++)throw new Error('lost connection');return download(ref);}};
  await b.supervisor({client,onEvent:event=>events.push(event.status)}).serve();
  assert.deepEqual(events,['blocked','completed']);
  assert.equal(looks,2,'nothing is left to try after the check ran');
  assert.equal(b.workflow.getTask('job').verifications[0].outcome,'passed');
});

test('a task cannot depend on the work it is a part of', t => {
  const b=remoteBoard();t.after(()=>b.control.close());
  const child=(taskId,parentTask,dependencies=[])=>b.create({taskId,parentTask,dependencies,verificationPolicy:byReview});
  b.create({taskId:'whole',assignee:'lead',verificationPolicy:byReview});
  assert.throws(()=>child('part','whole',['whole']),/part cannot depend on whole/);
  child('section','whole');
  assert.throws(()=>child('detail','section',['whole']),/detail cannot depend on section/,'whole waits for section');
  b.create({taskId:'after',dependencies:['whole'],verificationPolicy:byReview});
  assert.throws(()=>child('late','whole',['after']),/late cannot depend on whole/,'after waits for whole');
  assert.equal(b.workflow.listTasks().length,3,'a refused task is not stored');
  child('first','whole');
  assert.equal(child('second-part','whole',['first']).status,'waiting_dependency','parts of one task may wait for each other');
  assert.equal(child('second-part','whole',['first']).taskId,'second-part','giving out the same task again still works');
});

// The helper the check starts holds the check's output open and has a process group of its own.
const startHelper="const helper=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'inherit',detached:true,cwd:require('node:os').tmpdir()});console.log('helper '+helper.pid);";
async function runHelperGate(t,gate){
  const b=remoteBoard();t.after(()=>b.control.close());
  b.create({taskId:'job',gates:[gate]});b.handIn('job');
  const [run]=await b.supervisor().drain();
  const diagnostics=JSON.parse(b.workflow.artifacts.get(run.result.diagnosticsRef)),helper=Number(/helper (\d+)/.exec(diagnostics.stdout)?.[1]);
  assert.ok(helper>0,'output received before the end is kept');
  const alive=()=>{try{process.kill(helper,0);return true;}catch{return false;}};
  t.after(()=>{if(alive())process.kill(helper,'SIGKILL');});
  return{result:run.result,alive};
}
test('a check that passed counts as passed although a helper it left behind still holds its output', async t => {
  const {result}=await runHelperGate(t,nodeGate(startHelper+'process.exit(0)',{timeoutMs:15000}));
  assert.deepEqual([result.outcome,result.reason],['passed',null]);
});
test('a check that runs out of time ends with the processes it started', async t => {
  // On Linux and macOS a helper in a group of its own outlives the check; one in the check's group does not.
  const code=process.platform==='win32'?startHelper:startHelper.replace('detached:true,','');
  const started=Date.now(),{result,alive}=await runHelperGate(t,nodeGate(code,{timeoutMs:3000}));
  assert.equal(result.outcome,'timed_out');assert.ok(Date.now()-started<25000,'it does not wait for the helper to end by itself');
  for(let tries=0;alive()&&tries<50;tries++)await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(alive(),false,'the helper ended too');
});

test('line-ending attributes neither block a Git candidate nor change the bytes that are reviewed and checked', async t => {
  const f=fixture();t.after(()=>f.workflow.close());
  const git=(...args)=>execFileSync('git',args,{cwd:f.cwd,encoding:'utf8',windowsHide:true}).trim();
  git('config','core.autocrlf','false');
  writeFileSync(join(f.cwd,'.gitattributes'),'* text=auto\n*.cmd text eol=crlf\n');writeFileSync(join(f.cwd,'run.cmd'),'@echo off\r\n');writeFileSync(join(f.cwd,'notes.txt'),'one\ntwo\n');
  git('add','.');git('commit','-m','Windows script');
  assert.equal(git('cat-file','-s','HEAD:run.cmd'),'10','Git stores the script with plain line ends');
  const frozen=captureGitSource(f.workflow.artifacts,f.cwd,{repository:'example/repository',baseline:f.submission.source.baseline});
  const archive=f.workflow.artifacts.get(frozen.artifact.ref);
  assert.ok(archive.includes('@echo off\n')&&!archive.includes('@echo off\r\n'),'reviewers get the stored bytes');
  f.workflow.createTask({...f.task,gates:[nodeGate("const{readFileSync}=require('node:fs');process.exit(['run.cmd','notes.txt'].some(name=>readFileSync(name,'utf8').includes('\\r'))?1:0)")]});
  f.workflow.claim('repair','builder');
  f.workflow.submit('repair','builder',{...f.submission,source:frozen.source,artifacts:[frozen.artifact,frozen.bundle]});
  const run=await runVerification(f.workflow,{runId:'crlf',candidateId:'candidate-one',gateId:'check',cwd:f.cwd});
  assert.equal(run.result.outcome,'passed',run.result.reason);
  assert.equal(git('check-attr','text','--','run.cmd'),'run.cmd: text: set','the repository keeps its own settings');
});
