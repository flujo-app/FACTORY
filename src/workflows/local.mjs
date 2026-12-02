import { FactoryWorkflow } from './engine.mjs';
import { callWorkflowTool, workflowTools } from './tools.mjs';
import { startVerification, reconcileVerification, runVerification } from './verifier.mjs';
import { captureGitSource } from './source.mjs';
import { candidateTool, submitWorkspaceCandidate } from './candidate.mjs';
import { materializeWorkspace } from './workspace.mjs';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';

export const localWorkflowTools = workflowTools.concat([candidateTool,{
  name: 'factory_verification', description: 'Execute or reconcile a declared objective gate on an exact clean candidate checkout. Scope authorization is explicit. runId defaults to one name per candidate and gate, so asking again picks up the same run; leave out cwd for handed-in files (factory_submit_workspace) and exactly those files are checked in a fresh folder of their own (hand in everything the check needs).',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['capture','start','run','reconcile'] }, runId: { type: 'string' }, candidateId: { type: 'string' }, gateId: { type: 'string' }, cwd: { type: 'string' }, repository: { type: 'string' }, baseline: { type: 'string' }, environment: { type: 'object' },
  } },
}]);
export async function callLocalWorkflowTool(database, name, args = {}, {actor='root',allowedScopes=['development']} = {}) {
  if (Object.hasOwn(args,'actor') || Object.hasOwn(args,'allowedScopes')) throw new Error('Actor and verification policy are bound by the trusted launcher, not tool arguments.');
  const workflow = new FactoryWorkflow(database);
  try {
    if(name===candidateTool.name)return await submitWorkspaceCandidate({...args,cwd:process.cwd(),directory:resolve(dirname(database),'candidate-captures',actor),client:{
      task:taskId=>workflow.getTask(taskId),upload:bytes=>workflow.artifacts.put(bytes),call:(tool,input)=>callWorkflowTool(workflow,actor,tool,input),
    }});
    if (name === 'factory_verification') {
      if (args.action === 'capture') return captureGitSource(workflow.artifacts, args.cwd, args);
      if (actor !== 'root') throw new Error('Executable verification requires the trusted supervisor process.');
      if (args.action === 'start') return startVerification(workflow, {...gateRun(workflow,args),allowedScopes});
      if (args.action === 'run') { const input = gateRun(workflow,args); return tidyGateRun(workflow, input, await runVerification(workflow, {...input,allowedScopes})); }
      if (args.action === 'reconcile') { const runId = args.runId ?? gateRunId(args.candidateId, args.gateId); return tidyGateRun(workflow, {...args,runId}, reconcileVerification(workflow, runId)); }
      throw new TypeError('Unknown verification action.');
    }
    // Root is the supervisor at the top of the tree: it may assign to any team (a lead's too) and reads every event.
    return callWorkflowTool(workflow, actor, name, args, { supervisor: actor === 'root' });
  } finally { workflow.close(); }
}
// One run per candidate and gate by default, so asking again picks up the first run instead of starting a second.
// A handed-in folder of files needs no checkout from the caller: its exact frozen files are written into a fresh
// folder next to the board and checked there, because the shared work folder also holds the board and other files.
/**
 * The default name of one candidate's run of one gate. A hash of both ids keeps it unambiguous (candidate "a-b" with
 * gate "c" and candidate "a" with gate "b-c" differ) and short enough for any ids; the readable start helps people.
 */
export function gateRunId(candidateId, gateId) {
  const part = value => String(value ?? '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 40);
  return `${part(candidateId) || 'run'}-${part(gateId)}-${createHash('sha256').update(JSON.stringify([candidateId, gateId])).digest('hex').slice(0, 12)}`;
}
function gateRun(workflow, args) {
  const runId = args.runId ?? gateRunId(args.candidateId, args.gateId);
  if (args.cwd !== undefined || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(runId)) return {...args,runId};
  const candidate = workflow.candidate(args.candidateId);
  if (candidate.source.kind !== 'workspace') throw new Error('A Git candidate needs cwd: a clean checkout of its exact commit.');
  if (!workflow.getTask(candidate.taskId).gates.some(gate => gate.id === args.gateId)) throw new Error('Unknown gate for this candidate\'s task.');
  const cwd = resolve(workflow.artifacts.directory, '..', 'workflow-runs', runId, 'candidate');
  if (!existsSync(cwd)) {
    // Written aside and then moved into place, so a crash or a failed copy never leaves a half-written folder,
    // under the final name or beside it.
    const staging = `${cwd}.${process.pid}.${Date.now()}`;
    try { materializeWorkspace(workflow.artifacts, candidate.source.snapshot, staging); renameSync(staging, cwd); }
    catch (error) { rmSync(staging, {recursive:true,force:true}); if (!existsSync(cwd)) throw error; }
  }
  return {...args,runId,cwd};
}
/**
 * Once a run has its result, the copies of the handed-in files it ran on (this module's `candidate/`, the runner's
 * `s/` and `h/`) are removed: they sit in the shared work folder, where a builder's own test run or a later hand-in
 * would otherwise pick up old files. The request and receipt stay, so the run can still be reconciled.
 */
function tidyGateRun(workflow, args, state) {
  if (state?.status === 'completed' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(args.runId ?? '')) {
    const directory = resolve(workflow.artifacts.directory, '..', 'workflow-runs', args.runId);
    for (const copy of ['candidate', 's', 'h']) rmSync(resolve(directory, copy), { recursive: true, force: true });
  }
  return state;
}
