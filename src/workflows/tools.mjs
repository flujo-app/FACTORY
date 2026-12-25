import { listWorkflowTemplates, getWorkflowTemplate, buildWorkflowTask } from './templates.mjs';
import { readWorkspaceFile, readWorkspaceManifest } from './workspace.mjs';

const gateSchema = {
  type:'object', additionalProperties:false, required:['id','command','args','adapter','scope'],
  properties:{
    id:{type:'string'}, command:{type:'string',description:'Executable name; $node uses the verifier Node binary. Commands execute without a shell.'},
    args:{type:'array',items:{type:'string'}},
    adapter:{type:'string',enum:['exit-code','node-tap','json-summary'],description:'exit-code for assertion scripts and commands with authoritative exit status; node-tap for complete Node TAP results; json-summary for a complete Jest-style result.'},
    scope:{type:'string',enum:['development','publication','release','live'],description:'Must be authorized by the task and trusted verifier.'},
    timeoutMs:{type:'integer',minimum:1},minimumTests:{type:'integer',minimum:1},
    writablePaths:{type:'array',items:{type:'string'},description:'Relative generated-output paths, never reviewed input paths.'},
  },
};
const verificationPolicySchema = {type:'object',additionalProperties:false,required:['mode'],properties:{
  mode:{type:'string',enum:['objective','review-only']},reason:{type:'string',description:'Required for review-only; explain why executable gates do not apply.'},
}};

export const workflowTools = [
  ['factory_candidate_files','Inspect immutable candidate deliverables. Omit path to list files; supply path to read a bounded range, with no local workspace changes.',{candidateId:{type:'string'},path:{type:'string'},offset:{type:'integer',minimum:0},length:{type:'integer',minimum:1,maximum:65536},after:{type:'integer',minimum:0}}],
  ['factory_assign', 'Assign a generic task to your team. The SDK selects its one independent reviewer. Keep the original goal as a parent task and integrate accepted child outputs into its final candidate.', {
    taskId:{type:'string'}, assignee:{type:'string'}, problem:{type:'string'}, acceptance:{type:'string'}, baseline:{type:'string'}, parentTask:{type:'string',description:'The task this one is part of. A parent can be handed in only after all its child tasks are accepted, and its owner is woken then to integrate them.'}, dependencies:{type:'array',items:{type:'string'}}, gates:{type:'array',items:gateSchema}, verificationPolicy:verificationPolicySchema,
    checklist:{type:'array',items:{type:'string'},description:'Optional short items its owner ticks off with factory_task_progress, for example the parts of what counts as done. The reviewer sees which are still open at hand-in.'},
    maxTaskMinutes:{type:'integer',minimum:1,maximum:43200,description:'Optional time limit. With no accepted hand-in this many minutes after the task was given to its owner (and could start), it is taken from the owner and goes where releaseTo says.'},
    maxIdleTurns:{type:'integer',minimum:1,maximum:10000,description:'Optional no-progress limit. After this many turns of its owner in a row with no hand-in, no new child task and no further checklist item done, it is taken from the owner and goes where releaseTo says.'},
    releaseTo:{anyOf:[{type:'string',enum:['lead','supervisor']},{type:'array',minItems:1,maxItems:20,items:{type:'string'}}],description:"Where a task a limit stops goes: 'lead' (the default: the owner's team lead; a lead's own task goes to the supervisor), 'supervisor' (paused until the supervisor decides) or agent ids tried in order, then the supervisor."},
    partInstructions:{type:'string',description:'Optional rules every part of this task follows if its owner splits it with factory_plan_parts: how to work and how to hand in. Its owner then only lists the parts.'},
    partDefaults:{type:'object',additionalProperties:false,description:'Optional plan options for factory_plan_parts on this task (limits of each attempt and one budget). Where the planner gives the same limit too, the stricter one holds.',properties:{
      maxParallel:{type:'integer',minimum:1,maximum:50}, maxAttempts:{type:'integer',minimum:1,maximum:10}, maxRejections:{type:'integer',minimum:1,maximum:20},
      partMinutes:{type:'integer',minimum:1,maximum:43200}, maxIdleTurns:{type:'integer',minimum:1,maximum:10000}, minPartMinutes:{type:'integer',minimum:1,maximum:600},
      maxPartChars:{type:'integer',minimum:300,maximum:6000}, finalCheck:{type:'boolean'},
      budget:{type:'object',additionalProperties:false,properties:{minutes:{type:'integer',minimum:1},attempts:{type:'integer',minimum:1}}},
    }},
  }],
  ['factory_change_task', 'Change a task that is already given out: its text, its tests, who has it, or whether it is still to be done. Give only what changes. Everyone it concerns gets a message at once. With a new text whoever works on it claims it again, and only a hand-in made for that text counts; give the task an earlier text back, exactly as it was, and what was handed in for it counts again. What was there before stays readable with factory_workflow {action:"history", taskId}. A task that is done is not changed: with a new text, a new task is made from it, and the answer is that one. A lead changes the child tasks of its own tasks and the tasks of its team.', {
    taskId:{type:'string'}, problem:{type:'string',description:'The new text of the task: what is to be done, in full.'}, acceptance:{type:'string',description:'The new text of when it is done, in full.'},
    gates:{type:'array',items:gateSchema,description:'All tests the task has from now on, for example when one cannot start on this computer. What is handed in already stays and is checked with these. An empty list: the review is the only check; say why in reason.'},
    assignee:{type:['string','null'],description:'The agent who has the task from now on; null for nobody.'},
    takenBack:{type:'boolean',description:'true: the task is no longer to be done, and nothing waits for it any more. false: it is to be done after all, and goes on where it stood.'},
    reason:{type:'string',description:'Optional: why, in short words. Everyone it concerns reads it.'},
  }],
  ['factory_plan_parts', 'Split a large task you own into small parts, so each builder gets one concrete point it can finish. Give each part an id, a title, its problem (one point, a few sentences), its acceptance, the test that proves it, and the parts it builds on (dependsOn). The board gives a part to a builder once the parts it builds on are accepted, tries a failed part again alone with another builder, checks all parts together at the end, and shares one budget between them. You are woken to integrate once every part is finished. action "get" reads the plan; "redo" has one finished or failed part done again (part, reason); "budget" changes the budget (supervisor only).', {
    action:{type:'string',enum:['plan','get','redo','budget'],description:'plan (the default), get, redo or budget.'},
    parentTask:{type:'string',description:'The task you split: the one you own.'},
    parts:{type:'array',minItems:2,maxItems:50,items:{type:'object',additionalProperties:false,required:['id','title','problem','acceptance','test'],properties:{
      id:{type:'string',description:'Short name: letters, digits, _ or -.'}, title:{type:'string'},
      problem:{type:'string',description:'What to build for this one point, in a few sentences. One part is one point, not a list of them.'},
      acceptance:{type:'string',description:'When this part is done.'},
      test:{type:'string',description:'The test that proves it is done: file and what it checks, or the command.'},
      dependsOn:{type:'array',items:{type:'string'},description:'Parts this one builds on. It starts once they are accepted.'},
      checklist:{type:'array',maxItems:10,items:{type:'string'}}, gates:{type:'array',items:gateSchema},
    }}},
    builders:{type:'array',maxItems:50,items:{type:'string'},description:'Who builds the parts. Default: every builder of your team.'},
    maxParallel:{type:'integer',minimum:1,maximum:50,description:'Parts worked on at the same time. Default: one per builder.'},
    maxAttempts:{type:'integer',minimum:1,maximum:10,description:'Tries per part before the plan waits for a decision. Default 3.'},
    maxRejections:{type:'integer',minimum:1,maximum:20,description:'Reviews that send an attempt back before another builder tries the part. Default 3.'},
    partMinutes:{type:'integer',minimum:1,maximum:43200,description:'Time limit of one attempt, in minutes.'},
    maxIdleTurns:{type:'integer',minimum:1,maximum:10000,description:'No-progress limit of one attempt: turns of its builder in a row with no hand-in and no further checklist item done.'},
    minPartMinutes:{type:'integer',minimum:1,maximum:600,description:'With a budget in minutes: the shortest share worth starting a part with. Default 10.'},
    maxPartChars:{type:'integer',minimum:300,maximum:6000,description:'Longest problem text of one part. Default 1500.'},
    finalCheck:{type:'boolean',description:'Add a last part that puts all parts together and runs every test (default true).'},
    budget:{type:'object',additionalProperties:false,properties:{minutes:{type:['integer','null'],minimum:1},attempts:{type:['integer','null'],minimum:1}},description:'One budget for all parts: minutes of work (each attempt gets its share of what is left as its time limit) and attempts in all.'},
    instructions:{type:'string',description:'Rules every part follows (how to work, how to hand in). Default: the partInstructions of the task.'},
    // The limits below default to the partDefaults the task was assigned with; where both are given, the stricter holds.
    verificationPolicy:verificationPolicySchema,
    part:{type:'string',description:'For redo: the part to do again.'}, reason:{type:'string',description:'For redo: why.'},
  }],
  ['factory_task_progress', 'Report the progress of a task you own: send its whole checklist each time, every item with its status (pending, in_progress, done or cancelled). Items given out with the task stay on the list; mark one cancelled rather than leaving it out. The supervisor, the observatory and the reviewer see "3 of 5 done", and items still open are listed when you hand in.', {
    taskId:{type:'string'}, items:{type:'array',minItems:1,items:{type:'object',required:['content','status'],additionalProperties:false,properties:{content:{type:'string'},status:{type:'string',enum:['pending','in_progress','done','cancelled']}}}},
  }],
  ['factory_review', 'Record independent review of an exact immutable candidate. Acceptance requires no unresolved findings; executable checks remain separate.', {
    candidateId:{type:'string'}, accepted:{type:'boolean'}, rationale:{type:'string'}, findings:{type:'array',items:{type:'object',required:['id','requirement','description'],properties:{id:{type:'string'},requirement:{type:'string'},description:{type:'string'}},additionalProperties:false}},
  }],
  ['factory_workflow', 'Read or advance durable candidate/review workflows. Acceptance is derived from independent review plus executable gates.', {
    action: { type: 'string', enum: ['create','get','list','claim','submit','review','revise','pause','packet','next','specification','history'] },
    taskId: { type: 'string' }, candidateId: { type: 'string' }, paused: { type: 'boolean' }, input: { type: 'object' },
  }],
  ['factory_workflow_events', 'Read filtered incremental workflow events. Persist the returned cursor, including empty pages.', {
    after: { anyOf:[{type:'integer',const:0},{type:'string'}] }, limit: { type: 'integer', minimum: 1, maximum: 500 }, taskId: { type: 'string' }, types: { type: 'array', items: { type: 'string' } },
  }],
  ['factory_artifact', 'Publish immutable portable bytes or read verified chunks by sha256 reference. Compose chunk refs for larger artifacts.', {
    action: { type: 'string', enum: ['put','read','describe','compose'] }, data: { type: 'string' }, ref: { type: 'string' }, refs: { type: 'array', maxItems: 512, items: { type: 'string' } }, offset: { type: 'integer' }, length: { type: 'integer' },
  }],
  ['factory_knowledge', 'Retrieve focused accepted knowledge or curate a version with accepted candidate provenance.', {
    action: { type: 'string', enum: ['search','curate'] }, query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 }, input: { type: 'object' },
  }],
  ['factory_workflow_templates', 'List, read or instantiate executable workflow contracts.', {
    action: { type: 'string', enum: ['list','get','build'] }, name: { type: 'string' }, input: { type: 'object' },
  }],
].map(([name,description,properties]) => ({ name, description, inputSchema: { type: 'object', properties, additionalProperties: false,
  ...(name==='factory_assign'?{required:['taskId','assignee','problem','acceptance','verificationPolicy']}:name==='factory_review'?{required:['candidateId','accepted','rationale']}:name==='factory_task_progress'?{required:['taskId','items']}:name==='factory_plan_parts'?{required:['parentTask']}:name==='factory_change_task'?{required:['taskId']}:{}),
} }));

export function callWorkflowTool(workflow, actor, name, args = {}, { supervisor = false, authorize = () => {} } = {}) {
  const coordinator = () => { if (!supervisor) workflow.actor(actor, ['coordinator']); };
  if(name==='factory_candidate_files'){
    const candidate=workflow.candidate(args.candidateId);if(candidate.source.kind!=='workspace')throw new Error('This candidate uses the legacy Git artifact adapter.');
    if(args.path!==undefined)return readWorkspaceFile(workflow.artifacts,candidate.source.snapshot,args.path,args);
    const after=args.after??0;if(!Number.isSafeInteger(after)||after<0)throw new TypeError('Use a nonnegative file offset.');
    const files=readWorkspaceManifest(workflow.artifacts,candidate.source.snapshot).files;
    return{candidateId:candidate.id,snapshot:candidate.source.snapshot,files:files.slice(after,after+100).map(({path,size})=>({path,size})),next:after+100<files.length?after+100:null};
  }
  if (name === 'factory_assign') {
    coordinator();
    const assigned=workflow.db.prepare('SELECT parent_id,role FROM cells WHERE id=?').get(args.assignee);
    if(!assigned)throw new Error('Unknown assigned team member.');
    const team=assigned.role==='coordinator'?args.assignee:assigned.parent_id;
    // A lead assigns to its own team, or to a lead directly below it (whose own reviewer then reviews).
    if(!supervisor && team!==actor && !(assigned.role==='coordinator' && assigned.parent_id===actor))throw new Error('Assign only your own team.');
    // A task a limit stops may go on only to agents its lead could assign it to.
    for(const member of !supervisor && Array.isArray(args.releaseTo)?args.releaseTo:[]){
      const next=workflow.db.prepare('SELECT parent_id,role FROM cells WHERE id=?').get(member);
      if(!next||(next.role==='coordinator'?member:next.parent_id)!==actor&&!(next.role==='coordinator'&&next.parent_id===actor))throw new Error(`releaseTo may name only your own team; ${member} is not in it.`);
    }
    const reviewers=workflow.db.prepare("SELECT id FROM cells WHERE parent_id=? AND role='verifier' AND status='ready'").all(team);
    if(reviewers.length!==1)throw new Error('A team must have exactly one independent reviewer.');
    const input={...args,reviewerId:reviewers[0].id};authorize(input);return workflow.createTask(input);
  }
  if(name==='factory_change_task')return workflow.changeTask(args.taskId,args,actor,{supervisor,authorize});
  if(name==='factory_review')return workflow.review(args.candidateId,actor,args);
  if(name==='factory_plan_parts'){
    const {action='plan',...input}=args;
    // A lead names only builders it may assign (its own team), and on a cloud board only its own machine: authorize.
    if(action==='plan')return workflow.planParts(input,actor,{supervisor,authorize});
    if(action==='get')return workflow.partPlan(input.parentTask);
    if(action==='redo')return workflow.redoPart(input.parentTask,input.part,actor,{reason:input.reason,supervisor});
    if(action==='budget'){if(!supervisor)throw new Error('Only the supervisor changes the budget of a plan.');return workflow.setPartBudget(input.parentTask,input.budget);}
    throw new TypeError('action is plan, get, redo or budget.');
  }
  if(name==='factory_task_progress')return workflow.reportProgress(args.taskId,actor,args.items,{supervisor});
  if (name === 'factory_workflow') {
    if (args.action === 'create') { coordinator(); authorize(args.input); return workflow.createTask(args.input); }
    // Each look reads the board as one moment: a hand-in by another process halfway would show a task without its candidate.
    const look = operation => workflow.control.snapshot(operation);
    if (args.action === 'get') return look(() => workflow.getTask(args.taskId));
    if (args.action === 'specification') return workflow.taskSpecification(args.taskId);
    if (args.action === 'history') return look(() => workflow.taskHistory(args.taskId));
    if (args.action === 'list') return look(() => ({ tasks: workflow.listTasks() }));
    if (args.action === 'packet') return look(() => workflow.reviewPacket(args.candidateId));
    if (args.action === 'next') return look(() => ({ actions: workflow.nextActions(actor) }));
    if (args.action === 'claim') return workflow.claim(args.taskId, actor, args.input);
    if (args.action === 'submit') return workflow.submit(args.taskId, actor, args.input);
    if (args.action === 'review') return workflow.review(args.candidateId, actor, args.input);
    if (args.action === 'revise') return workflow.revise(args.taskId, actor);
    if (args.action === 'pause') { coordinator(); authorize(workflow.getTask(args.taskId)); return workflow.pauseTask(args.taskId, args.paused, actor); }
  }
  if (name === 'factory_workflow_events') return workflow.events({ ...args, ...(supervisor ? {} : { actor }) });
  if (name === 'factory_artifact') {
    if (args.action === 'put') {
      if (typeof args.data !== 'string' || args.data.length > 1400000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.data)) throw new TypeError('Supply at most 1 MiB of base64 artifact bytes per chunk.');
      return workflow.artifacts.put(Buffer.from(args.data,'base64'));
    }
    if (args.action === 'read') return workflow.artifacts.readChunk(args.ref, args);
    if (args.action === 'describe') return workflow.artifacts.describe(args.ref);
    if (args.action === 'compose') {
      if (!Array.isArray(args.refs) || !args.refs.length || args.refs.length > 512) throw new TypeError('Supply 1–512 chunk references.');
      let size = 0; const chunks = args.refs.map(ref => { const bytes = workflow.artifacts.get(ref); size += bytes.length; if (size > 128 * 1024 * 1024) throw new TypeError('Cloud artifact limit is 128 MiB.'); return bytes; });
      return workflow.artifacts.put(Buffer.concat(chunks));
    }
  }
  if (name === 'factory_knowledge') {
    if (args.action === 'search') return { records: workflow.searchKnowledge(args.query, { limit: args.limit }) };
    if (args.action === 'curate') return workflow.curateKnowledge(args.input, actor);
  }
  if (name === 'factory_workflow_templates') {
    if (args.action === 'list') return { templates: listWorkflowTemplates() };
    if (args.action === 'get') return getWorkflowTemplate(args.name);
    if (args.action === 'build') return buildWorkflowTask(args.name, args.input);
  }
  throw new TypeError('Unknown workflow tool/action.');
}
