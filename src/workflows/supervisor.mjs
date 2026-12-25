import { mkdirSync, existsSync, renameSync, rmSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { FactoryControl } from '../control.mjs';
import { FactoryWorkflow } from './engine.mjs';
import { contentDigest } from './artifacts.mjs';
import { NOT_WAITED_FOR } from './changes.mjs';
import { runVerification } from './verifier.mjs';
import { materializeWorkspace, readWorkspaceManifest } from './workspace.mjs';

/** Trusted local verifier service for a remote board. It never invokes a model or grants delivery permission. */
export class FactoryWorkflowSupervisor {
  constructor({ client, directory, repositories = {}, allowedScopes = ['development'], onEvent = () => {} }) {
    if (!isAbsolute(directory ?? '') || !repositories || typeof repositories !== 'object') throw new TypeError('Select a private service directory and explicit repository-to-checkout mapping.');
    for (const path of Object.values(repositories)) if (!isAbsolute(path)) throw new TypeError('Repository checkout paths must be absolute.');
    this.client = client; this.directory = directory; this.repositories = repositories; this.allowedScopes = allowedScopes; this.onEvent = onEvent;
  }
  async verify(candidateId, gateId, { signal } = {}) {
    const packet = await this.client.reviewPacket(candidateId), candidate = packet.candidate;
    const task = await this.client.task(candidate.taskId), repositoryPath = this.repositories[candidate.source.repository];
    // The task as given out, not as it stands now: a limit may have moved it, and its checklist has progressed since.
    const original = await this.client.taskSpecification(candidate.taskId);
    const workspace = candidate.source.kind === 'workspace';
    if ((!workspace && !repositoryPath) || task.candidate?.id !== candidateId) throw new Error('Candidate is superseded or its repository is not configured for this verifier.');
    const changedGate = task.testsRevision ? task.gates.find(gate => gate.id === gateId) : undefined;
    const key = contentDigest({ candidateId, manifestRef: candidate.manifestRef, gateId, ...(changedGate ? { gate: changedGate } : {}) });
    const directory = resolve(this.directory,key.slice(0,24)); mkdirSync(directory,{recursive:true,mode:0o700});
    const database = resolve(directory,'control.sqlite'), cwd = resolve(directory,'source');
    const control = new FactoryControl(database);
    try {
      if (!control.db.prepare('SELECT id FROM control WHERE id=1').get()) control.initializeSwarm({mission:original.problem,budgetCents:0,maxCells:4,maxDepth:2},[
        {cellId:original.assignee,parentId:'root',role:'developer',budgetCents:0,purpose:original.problem},
        {cellId:original.reviewerId,parentId:'root',role:'verifier',budgetCents:0,purpose:original.problem},
      ]);
      const workflow = new FactoryWorkflow(database,{control});
      for (const artifact of [...candidate.artifacts,{ref:candidate.manifestRef}]) {
        const bytes = await this.client.download(artifact.ref);
        if (workflow.artifacts.put(bytes).ref !== artifact.ref) throw new Error('Imported artifact mismatch.');
      }
      if(workspace){
        const snapshot=readWorkspaceManifest(workflow.artifacts,candidate.source.snapshot);
        for(const ref of new Set(snapshot.files.flatMap(file=>file.chunks.map(chunk=>chunk.ref)))){
          const bytes=await this.client.download(ref);if(workflow.artifacts.put(bytes).ref!==ref)throw new Error('Imported workspace chunk mismatch.');
        }
      }
      const manifest = workflow.artifacts.getJSON(candidate.manifestRef);
      if (contentDigest(manifest.source) !== contentDigest(candidate.source) || contentDigest(manifest.artifacts) !== contentDigest(candidate.artifacts)
        || manifest.taskId !== task.taskId || manifest.submissionId !== candidateId) throw new Error('Review packet does not match the frozen manifest.');
      const git = (args, options={}) => execFileSync('git',['-c','core.longpaths=true',...args],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],...options});
      if (!existsSync(cwd)) {
        // Written aside and then moved into place, so a crash or a full disk never leaves a half copy under the final name.
        const staging = cwd + '.next'; rmSync(staging,{recursive:true,force:true});
        if (workspace) materializeWorkspace(workflow.artifacts,candidate.source.snapshot,staging);
        else git(['clone','--shared','--no-checkout',repositoryPath,staging]);
        renameSync(staging,cwd);
      }
      const bundle = candidate.artifacts.find(artifact=>artifact.kind==='git-bundle');
      if (bundle && !workspace) {
        git(['bundle','verify',workflow.artifacts.path(bundle.ref)],{cwd});
        git(['fetch',workflow.artifacts.path(bundle.ref),'HEAD'],{cwd});
      }
      // A retained checkout may contain a running or incomplete verifier; never reset it on restart.
      if (!control.db.prepare('SELECT id FROM workflow_tasks WHERE id=?').get(task.taskId)) {
        if (!workspace) git(['checkout','--detach',candidate.source.commit],{cwd});
        // The isolated verifier mirrors the original immutable specification. Dependency acceptance
        // is checked by the remote authority; mirror placeholders retain the original IDs/digests.
        const imported = new Set();
        const importContext = async (contextId, requiredAccepted) => {
          if (imported.has(contextId)) return; imported.add(contextId);
          const { coreStatus } = await this.client.task(contextId), context = await this.client.taskSpecification(contextId);
          if (requiredAccepted && !NOT_WAITED_FOR.includes(coreStatus)) throw new Error('Dependency is no longer accepted.');
          for (const dependency of context.dependencies ?? []) await importContext(dependency,true);
          if (context.parentTask) await importContext(context.parentTask,false);
          if (!control.db.prepare('SELECT id FROM workflow_tasks WHERE id=?').get(contextId)) {
            control.createTask({taskId:contextId,projectId:context.projectId,branch:context.branch,specification:{problem:context.problem,acceptance:context.acceptance,baseline:context.baseline}});
            control.db.prepare('UPDATE tasks SET status=? WHERE id=?').run(NOT_WAITED_FOR.includes(coreStatus) ? 'verified' : 'ready',contextId);
            control.db.prepare('INSERT INTO workflow_tasks(id,body) VALUES(?,?)').run(contextId,JSON.stringify(context));
          }
        };
        for (const dependency of original.dependencies ?? []) await importContext(dependency,true);
        if (original.parentTask) await importContext(original.parentTask,false);
        workflow.checkGates(task.gates);
        // The board already checked this task against its own members, who are not all in this mirror, so it is stored
        // as given out instead of being created again. All or nothing: a crash never leaves a task without its candidate.
        control.transaction(()=>{
          control.createTask({taskId:original.taskId,projectId:original.projectId,branch:original.branch,
            specification:{problem:original.problem,acceptance:original.acceptance,baseline:original.baseline,workflow:original}});
          if (control.task(original.taskId).spec_digest !== candidate.specDigest) throw new Error('Original workflow specification differs from the imported candidate.');
          workflow.db.prepare('INSERT INTO workflow_tasks(id,body) VALUES(?,?)').run(original.taskId,JSON.stringify(original));
          if (changedGate) workflow.db.prepare('INSERT INTO workflow_task_changes VALUES(?,1,?)').run(original.taskId,JSON.stringify({ at: task.changedAt, by: task.changedBy, what: ['tests'],
            problem: original.problem, acceptance: original.acceptance, textRevision: 0, gates: task.gates, verificationPolicy: task.verificationPolicy, testsRevision: 1, assignee: original.assignee, reviewerId: original.reviewerId, takenBack: false }));
          workflow.claim(original.taskId,original.assignee);
          workflow.db.prepare('INSERT INTO workflow_candidates VALUES(?,?,?,?)').run(candidateId,original.taskId,candidate.round,JSON.stringify(candidate));
          workflow.db.prepare('UPDATE workflow_tasks SET current=? WHERE id=?').run(candidateId,original.taskId);
          const lease=JSON.parse(workflow.db.prepare('SELECT body FROM workflow_leases WHERE task=?').get(original.taskId).body);
          control.submit(lease,{artifactPath:workflow.artifacts.path(candidate.manifestRef)});
        });
      }
      const run = await runVerification(workflow,{runId:`v-${key.slice(0,24)}`,candidateId,gateId,cwd,allowedScopes:this.allowedScopes},{signal});
      if (run.status === 'completed') {
        await this.client.upload(workflow.artifacts.get(run.result.diagnosticsRef));
        await this.client.recordVerification(candidateId,gateId,run.result);
      }
      this.onEvent({candidateId,gateId,...run}); return run;
    } finally { control.close(); }
  }
  async drain({ signal } = {}) {
    const { tasks } = await this.client.tasks(), results=[];
    for (const task of tasks) for (const gate of task.gates ?? []) {
      if (signal?.aborted) return results;
      if (!task.candidate || task.paused || task.waitingFor.length || !['review','verification'].includes(task.status)
        || !this.allowedScopes.includes(gate.scope) || task.verifications.some(result=>result.gateDigest===contentDigest(gate))) continue;
      try { results.push(await this.verify(task.candidate.id,gate.id,{signal})); }
      catch (error) { const blocked={status:'blocked',candidateId:task.candidate.id,gateId:gate.id,reason:error.message}; results.push(blocked); this.onEvent(blocked); }
    }
    return results;
  }
  async serve({ after = 0, signal } = {}) {
    let delay = 0, retryAt = Infinity;
    // A check that could not run (a lost connection, a full disk) causes no new event, so it is tried again by itself.
    const look = async () => {
      const blocked = (await this.drain({signal})).some(result => result.status === 'blocked');
      delay = blocked ? Math.min(delay ? delay * 2 : 5000, 300000) : 0; retryAt = blocked ? Date.now() + delay : Infinity;
    };
    await look();
    for await (const page of this.client.subscribe({after,signal,types:['candidate_submitted','resumed','dependency_ready','task_changed']})) {
      if (page.events.length || Date.now() >= retryAt) await look();
    }
  }
}
