#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Factory } from '../src/public-sdk.mjs';
import { localWorkflowTools, callLocalWorkflowTool } from '../src/workflows/local.mjs';
import { LocalWorkers } from '../src/local-workers.mjs';
import { herdrReporter, workerJob } from '../src/herdr.mjs';

const database = process.argv[2];
const options = process.argv.slice(3);
let boundActor='root', allowedScopes=['development'];
for (let index=0;index<options.length;index+=2) {
  if(options[index]==='--actor' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(options[index+1]??'')) boundActor=options[index+1];
  else if(options[index]==='--verification-scopes' && options[index+1]?.split(',').every(scope=>['development','publication','release','live'].includes(scope))) allowedScopes=options[index+1].split(',');
  else { process.stderr.write('Invalid trusted MCP launch options.\n'); process.exit(1); }
}
if (!database) {
  process.stderr.write('Usage: factory-mcp <database-path> [--actor <cell-id>] [--verification-scopes development,publication,release,live]\n');
  process.exit(1);
}
const factory = new Factory(database);
const workers = new LocalWorkers(database);
const definitions = [
  ['factory_template_list', 'List durable templates, including the default generic native FLUJO team.'],
  ['factory_template_read', 'Read a template and its revision.'],
  ['factory_template_create', 'Create a reusable template without provisioning or launching workers.'],
  ['factory_template_update', 'Update template settings against an expected revision.'],
  ['factory_template_delete', 'Delete a custom template or reset the generic override.'],
  ['factory_template_build', 'Build native FLUJO flow specifications using an installed model and observed tool inventory.'],
  ['factory_create', 'Create the team: its mission and its agents. Give each agent an id and a role: developer builds, verifier reviews (one verifier per team), coordinator leads a team of its own. An agent\'s parentId is root (the default) or a lead listed before it: for a lead with its own team, list the lead (role coordinator) first, then its developers and one verifier with parentId set to the lead. You are root, the supervisor.'],
  ['factory_add_agent', 'Add one agent to the team.'],
  ['factory_add_task', 'Add a plain task (no assigned worker or review). For reviewed work use factory_assign.'],
  ['factory_claim_task', 'Claim a plain task for an agent and receive a private lease. A task assigned with factory_assign is claimed by its own worker.'],
  ['factory_status', 'Read the team: agents, tasks and recorded actions.'],
  ['factory_pause', 'Pause: no new claims or actions until resumed.'],
  ['factory_resume', 'Resume after a pause.'],
  ['factory_start_worker', 'Start one agent of the team as its own Claude Code or Codex on this computer, in the background. It works the job board under that agent\'s name only and cannot act as anyone else. It has full access to this computer with no permission prompts. Returns once it is running; then watch it with factory_workers.'],
  ['factory_workers', 'See the workers started on this computer: running, finished or stopped, and the last things each one did.'],
  ['factory_stop_worker', 'Stop a worker started on this computer, with everything it started.'],
  ['factory_wait', 'Wait until something on the team changes (a task is claimed, handed in, reviewed or accepted, or a worker starts waiting or ends), up to the given seconds. Returns every task\'s status and every worker\'s state. Use it instead of sleeping or asking again and again.'],
];
const settings = { description: {type:'string'}, goalContext: {type:'string'},
  environment: {type:'object',additionalProperties:{type:'string'}},
  limits: {type:'object',additionalProperties:false,properties:{agentTurns:{type:'integer'},leadTurns:{type:'integer'},concurrency:{type:'integer'}}} };
const schemas = {
  factory_template_list: {},
  factory_template_read: {required:['name'],properties:{name:{type:'string'}}},
  factory_template_create: {required:['name'],properties:{name:{type:'string'},...settings}},
  factory_template_update: {required:['name','expectedRevision'],properties:{name:{type:'string'},expectedRevision:{type:'integer',minimum:0},...settings}},
  factory_template_delete: {required:['name','expectedRevision'],properties:{name:{type:'string'},expectedRevision:{type:'integer',minimum:0}}},
  factory_template_build: {required:['model'],properties:{name:{type:'string'},model:{type:'string'},
    availableServers:{type:'array',items:{type:'string'}}, availableTools:{type:'object',additionalProperties:{type:'array',items:{type:'string'}}}, limits:settings.limits}},
  factory_create: { required: ['mission'], properties: { mission: { type: 'string' }, budgetCents: { type: 'integer', minimum: 0 },
    agents: { type: 'array', items: { type: 'object', required: ['id'], properties: { id: { type: 'string' },
      role: { type: 'string', enum: ['developer', 'verifier', 'watcher', 'coordinator'] },
      parentId: { type: 'string', description: 'root (the default) or a lead listed before this agent.' }, budgetCents: { type: 'integer', minimum: 0 }, purpose: { type: 'string' } } } },
    maxCells: { type: 'integer', minimum: 1 }, maxDepth: { type: 'integer', minimum: 1 },
    growthMode: { type: 'string', enum: ['budget-only'] } } },
  factory_add_agent: { required: ['id'], properties: { id: { type: 'string' }, parentId: { type: 'string' },
    role: { type: 'string', enum: ['developer', 'verifier', 'watcher', 'coordinator'] },
    budgetCents: { type: 'integer', minimum: 0 }, purpose: { type: 'string' } } },
  factory_add_task: { required: ['id', 'projectId', 'branch', 'problem', 'acceptance', 'baseline'], properties: {
    id: { type: 'string' }, projectId: { type: 'string' }, branch: { type: 'string' },
    problem: { type: 'string' }, acceptance: { type: 'string' }, baseline: { type: 'string' } } },
  factory_claim_task: { required: ['taskId', 'agentId'], properties: { taskId: { type: 'string' },
    agentId: { type: 'string' }, ttlMs: { type: 'integer', minimum: 1 } } },
  factory_start_worker: { required: ['agentId'], properties: {
    agentId: { type: 'string', description: 'The agent this worker is. Not root.' },
    provider: { type: 'string', enum: ['claude', 'codex'], description: 'Which program runs it. Default claude.' },
    instructions: { type: 'string', description: 'Your own instructions, added after the built-in ones that teach the job board.' },
    cwd: { type: 'string', description: 'The folder it works in. Default: the folder this server runs in.' },
    model: { type: 'string', description: 'The program\'s model, for example opus or gpt-5.5. Default: its own default.' },
    endpointFile: { type: 'string', description: 'Use a self-hosted model: the endpoint description from factory-selfhost endpoint. Its key is read from the environment variable the file names.' },
  } },
  factory_workers: { properties: { agentId: { type: 'string' }, lines: { type: 'integer', minimum: 1, maximum: 50, description: 'How many recent steps to show per worker. Default 8.' } } },
  factory_stop_worker: { required: ['agentId'], properties: { agentId: { type: 'string' } } },
  factory_wait: { properties: { seconds: { type: 'integer', minimum: 1, maximum: 300, description: 'How long to wait at most. Default 50.' } } },
};
async function teamNow() {
  const { tasks } = await callLocalWorkflowTool(database, 'factory_workflow', { action: 'list' }, { actor: 'root', allowedScopes });
  return {
    tasks: tasks.map(task => ({ taskId: task.taskId, assignee: task.assignee, reviewerId: task.reviewerId, status: task.status, candidate: task.candidate?.id ?? null,
      ...(task.review ? { review: { accepted: task.review.accepted, findings: task.review.findings.length } } : {}) })),
    workers: workers.list({ lines: 1 }).map(worker => ({ agentId: worker.agentId, state: worker.state, turns: worker.turns, ...(worker.reason ? { reason: worker.reason } : {}), ...(worker.error ? { error: worker.error } : {}) })),
  };
}
async function waitForChange(seconds = 50) {
  const start = await teamNow(), first = JSON.stringify(start), until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    await new Promise(done => setTimeout(done, Math.min(1000, Math.max(0, until - Date.now()))));
    const now = await teamNow();
    if (JSON.stringify(now) !== first) return { changed: true, ...now };
  }
  return { changed: false, ...start };
}
const here = path => path === undefined ? process.cwd() : isAbsolute(path) ? path : resolve(process.cwd(), path);
function selfHosted(file) {
  if (file === undefined) return {};
  const modelProvider = JSON.parse(readFileSync(here(file), 'utf8'));
  const providerKey = process.env[modelProvider?.envKey];
  if (!providerKey) throw new Error(`Set ${modelProvider?.envKey} in this server's environment to the endpoint key.`);
  return { modelProvider, providerKey };
}
const methods = {
  factory_template_list: () => ({templates:factory.listTemplates()}),
  factory_template_read: args => {
    const record = factory.getTemplate(args.name);
    if (!record) throw Object.assign(new Error('Template does not exist.'), {code:'TEMPLATE_MISSING'});
    return record;
  },
  factory_template_create: args => factory.createTemplate(args),
  factory_template_update: ({name,...args}) => factory.updateTemplate(name,args),
  factory_template_delete: ({name,...args}) => factory.deleteTemplate(name,args),
  factory_template_build: ({name='generic',...args}) => ({flowSpecs:factory.buildTemplate(name,args)}),
  factory_create: args => factory.createSwarm(args),
  factory_add_agent: args => factory.addAgent(args),
  factory_add_task: args => factory.addTask(args),
  factory_claim_task: args => factory.claimTask(args),
  factory_status: () => factory.status(),
  factory_pause: () => factory.pause(),
  factory_resume: () => factory.resume(),
  factory_start_worker: ({ agentId, provider, instructions, cwd, model, endpointFile }) =>
    workers.start({ agentId, provider, instructions, cwd: here(cwd), model, ...selfHosted(endpointFile) }),
  factory_workers: ({ agentId, lines }) => ({ workers: workers.list({ agentId, lines }) }),
  factory_stop_worker: ({ agentId }) => workers.stop(agentId),
  factory_wait: ({ seconds }) => waitForChange(seconds),
};
const instructions = boundActor === 'root' ? [
  `FACTORY runs a team of AI agents from one board (${resolve(database)}). You are the supervisor, root: you plan and watch, the agents do the work, and work counts only once a second agent has reviewed it.`,
  'To run a team:',
  '1. factory_create: the mission and the agents. Give each one an id and a role: developer builds, verifier reviews (exactly one verifier per team). For a team with a lead, add the lead with role coordinator and give its developers and its one verifier parentId set to the lead, all in the same call.',
  "2. factory_assign: one task per piece of work, with the problem, what counts as done (acceptance) and a verificationPolicy: {mode:'review-only', reason} when the reviewer's judgment is the check, or {mode:'objective'} with gates (commands that must pass). The team's verifier becomes the reviewer. With a lead, assign the whole job to the lead: it splits it for its team.",
  '3. factory_start_worker: start each agent, the lead, the reviewer and every team member too, all at once (each waits until it has something to do). Each runs as its own Claude Code or Codex on this computer, with full access and no permission prompts.',
  "4. Watch with factory_wait (it returns when something changes), factory_workers (what each worker did last) and factory_candidate_files (the handed-in files). A task is done when its status is accepted; a worker ends on its own when nothing assigned to it, or to its lead, is left open. If a worker ended while its team still has open tasks, start it again.",
  "For an objective task, once it is handed in, run factory_verification {action:'run', candidateId, gateId} for each of its gates: it is accepted only when the reviewer accepts and every gate passes, and a failing gate sends the work back to its builder. A gate sees only a fresh copy of the handed-in files (never node_modules), so say in the task which files the builder must hand in for the check, its tests too. A gate's command runs without a shell: use command '$node' for Node (for example args ['--test','page.test.mjs']), since npm and npx are not programs of their own on Windows.",
  '5. factory_stop_worker stops a worker.',
].join('\n') : `You are ${boundActor}, one agent of a FACTORY team. These tools are your job board and already know who you are: everything you claim, hand in or review goes under the name ${boundActor}. Start with factory_workflow {action:"next"}.`;
const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const server = new Server({ name: 'factory-local', version: packageVersion }, { capabilities: { tools: {} }, instructions });
const readable = new Set(['factory_status','factory_template_list','factory_template_read','factory_template_build']);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: definitions.filter(([name])=>boundActor==='root'||readable.has(name)).map(([name, description]) => ({
  name, description, inputSchema: { type: 'object', additionalProperties: false, ...(schemas[name] ?? {}) },
  annotations: { readOnlyHint: ['factory_status','factory_template_list','factory_template_read','factory_template_build'].includes(name), openWorldHint: false },
})).concat(localWorkflowTools) }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  if(boundActor!=='root' && methods[request.params.name] && !readable.has(request.params.name)) return {isError:true,content:[{type:'text',text:'Only the supervisor may mutate legacy controller administration.'}]};
  const method = methods[request.params.name] ?? (localWorkflowTools.some(tool => tool.name === request.params.name)
    ? args => callLocalWorkflowTool(database, request.params.name, args, {actor:boundActor,allowedScopes}) : null);
  if (!method) return { isError: true, content: [{ type: 'text', text: 'Unknown tool.' }] };
  try {
    const result = await method(request.params.arguments ?? {});
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: `${error.code ?? 'FACTORY_ERROR'}: ${error.message}` }] };
  } finally { setImmediate(showJob); }
});
// A worker started by factory-lite inside a herdr pane shows its name and job in herdr's sidebar.
// Only a worker's own board does this (never root's), and only when factory-lite handed it herdr's settings.
const herdr = boundActor === 'root' ? null : herdrReporter({ program: process.env.FACTORY_HERDR_AGENT });
let shown, shownAt = 0, looking = false, again = false;
async function showJob() {
  if (!herdr) return;
  // One look at a time, so an older look can never finish after a newer one and put its job back.
  if (looking) { again = true; return; }
  looking = true;
  try {
    do {
      again = false;
      let job = null;
      try { job = workerJob((await callLocalWorkflowTool(database, 'factory_workflow', { action: 'list' }, { actor: 'root', allowedScopes })).tasks, boundActor); } catch {}
      const key = JSON.stringify(job);
      // Unchanged labels are sent again twice a day, before herdr's one-day limit removes them.
      if (key === shown && Date.now() - shownAt < 43_200_000) continue;
      shown = key; shownAt = Date.now();
      void herdr.show({ agentId: boundActor, job });
    } while (again);
  } finally { looking = false; }
}
// Other agents change the board too (a review sends work back): look again now and then.
if (herdr) setInterval(showJob, 15000).unref();
await server.connect(new StdioServerTransport());
void showJob();
