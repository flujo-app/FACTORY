import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { Factory } from './factory.mjs';
import { FactoryControl } from './control.mjs';
import { LocalWorkers } from './local-workers.mjs';
import { localWorkflowTools, callLocalWorkflowTool } from './workflows/local.mjs';
import { FactoryWorkflow } from './workflows/engine.mjs';
import { latestChanges, asChanged } from './workflows/changes.mjs';
import { MESSAGE_KINDS, readTeamInbox, sendTeamMessage, unreadCounts } from './team-messages.mjs';

/**
 * The tools of a local team board (`factory-mcp`), in one place: the MCP server and an app hosting a team in its own
 * process (`FactoryTeam`) offer exactly these, with the same names, descriptions, schemas and checks. The supervisor
 * (root) sees every tool; an agent's connection (`--actor`) sees the read-only ones, the messages and the workflow tools.
 */
const ACTOR = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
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
  ['factory_status', 'Read the team: agents, tasks and recorded actions, each checklist\'s progress and who has unread messages.'],
  ['factory_pause', 'Pause: no new claims or actions until resumed.'],
  ['factory_resume', 'Resume after a pause.'],
  ['factory_start_worker', 'Start one agent of the team as its own Claude Code or Codex on this computer, in the background. It works the job board under that agent\'s name only and cannot act as anyone else. It has full access to this computer with no permission prompts. Returns once it is running; then watch it with factory_workers.'],
  ['factory_workers', 'See the workers started on this computer: running, finished or stopped, and the last things each one did.'],
  ['factory_stop_worker', 'Stop a worker started on this computer, with everything it started.'],
  ['factory_wait', 'Wait until something on the team changes (a task is claimed, handed in, reviewed or accepted, a checklist moves, a message is sent, or a worker starts waiting or ends), up to the given seconds. Returns every task\'s status, every worker\'s state and your unread messages. Use it instead of sleeping or asking again and again.'],
  ['factory_message', 'Send a message. recipient: an agent id, "team" (everyone in your team; write @name to point it at someone), "lead" (your lead) or "root" (the supervisor). Agents reach their own team, their lead and root; leads also reach other leads. With replyTo and no recipient, the answer goes to whoever sent that message. Give a messageId to make a retry safe.'],
  ['factory_inbox', 'Read the messages sent to you: new ones by default, oldest first and those that @mention you first. Reading marks them read (markRead false leaves them unread, or give a list of message ids to mark). unreadOnly false shows older ones too. Messages have any length: of a long one you get the start, its size and how to read on (messageId, from and offset).'],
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
  factory_message: { required: ['recipient', 'text'], properties: {
    recipient: { type: 'string', description: 'An agent id, "team", "lead" or "root".' },
    text: { type: 'string', description: 'What to say, of any length.' },
    kind: { type: 'string', enum: MESSAGE_KINDS, description: 'question, answer, progress, blocker or handoff.' },
    replyTo: { type: 'string', description: 'The messageId of the message this answers.' },
    taskId: { type: 'string', description: 'The task this is about, if any.' },
    messageId: { type: 'string', description: 'Optional stable id, so a retry is not delivered twice.' },
  } },
  factory_inbox: { properties: {
    unreadOnly: { type: 'boolean', description: 'Only messages not yet read. Default true.' },
    markRead: { anyOf: [{ type: 'boolean' }, { type: 'array', items: { type: 'string' } }], description: 'true (the default) marks the returned messages read, false leaves them unread, a list of message ids marks just those.' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'At most this many messages. Default 50.' },
    from: { type: 'string', description: 'Only messages from this agent.' },
    messageId: { type: 'string', description: 'Only this message, also when you have read it before.' },
    offset: { type: 'integer', minimum: 0, description: 'With messageId: the character to read on from (nextOffset of the part before).' },
    length: { type: 'integer', minimum: 1, description: 'How many characters of each message to show at once. Default 20000.' },
  } },
};
const READ_ONLY = new Set(['factory_status', 'factory_template_list', 'factory_template_read', 'factory_template_build']);
/** The supervisor's tools that an agent's own connection also offers. */
const AGENT_TOOLS = new Set([...READ_ONLY, 'factory_message', 'factory_inbox']);

/** The tools a connection bound to `actor` offers, exactly as `factory-mcp <board> [--actor <actor>]` lists them. */
export function localBoardTools(actor = 'root') {
  return definitions.filter(([name]) => actor === 'root' || AGENT_TOOLS.has(name)).map(([name, description]) => ({
    name, description, inputSchema: { type: 'object', additionalProperties: false, ...(schemas[name] ?? {}) },
    annotations: { readOnlyHint: READ_ONLY.has(name), openWorldHint: false },
  })).concat(localWorkflowTools);
}

/** What a connection bound to `actor` is told about its job (the MCP server's `instructions`). */
export function localBoardInstructions(database, actor = 'root') {
  return actor === 'root' ? [
    `FACTORY runs a team of AI agents from one board (${resolve(database)}). You are the supervisor, root: you plan and watch, the agents do the work, and work counts only once a second agent has reviewed it.`,
    'To run a team:',
    '1. factory_create: the mission and the agents. Give each one an id and a role: developer builds, verifier reviews (exactly one verifier per team). For a team with a lead, add the lead with role coordinator and give its developers and its one verifier parentId set to the lead, all in the same call.',
    "2. factory_assign: one task per piece of work, with the problem, what counts as done (acceptance) and a verificationPolicy: {mode:'review-only', reason} when the reviewer's judgment is the check, or {mode:'objective'} with gates (commands that must pass). The team's verifier becomes the reviewer. With a lead, assign the whole job to the lead: it splits it for its team. Add a checklist (short items) when a task has parts: its owner ticks them off with factory_task_progress.",
    '3. factory_start_worker: start each agent, the lead, the reviewer and every team member too, all at once (each waits until it has something to do). Each runs as its own Claude Code or Codex on this computer, with full access and no permission prompts.',
    "4. Watch with factory_wait (it returns when something changes, new mail too), factory_workers (what each worker did last) and factory_candidate_files (the handed-in files). A task is done when its status is accepted; a worker ends on its own when nothing assigned to it, or to its lead, is left open. If a worker ended while its team still has open tasks, start it again.",
    "For an objective task, once it is handed in, run factory_verification {action:'run', candidateId, gateId} for each of its gates: it is accepted only when the reviewer accepts and every gate passes, and a failing gate sends the work back to its builder. A gate sees only a fresh copy of the handed-in files (never node_modules), so say in the task which files the builder must hand in for the check, its tests too. A gate's command runs without a shell: use command '$node' for Node (for example args ['--test','page.test.mjs']), since npm and npx are not programs of their own on Windows.",
    '5. factory_stop_worker stops a worker.',
    'Agents can message you (root) with questions and blockers: factory_inbox reads them, and factory_message reaches any agent, or "team" for everyone.',
  ].join('\n') : `You are ${actor}, one agent of a FACTORY team. These tools are your job board and already know who you are: everything you claim, hand in, review or send goes under the name ${actor}. Start with factory_workflow {action:"next"}. Talk to your team with factory_message and read what was sent to you with factory_inbox.`;
}

const here = (cwd, path) => path === undefined ? cwd : isAbsolute(path) ? path : resolve(cwd, path);
function selfHosted(cwd, env, file) {
  if (file === undefined) return {};
  const modelProvider = JSON.parse(readFileSync(here(cwd, file), 'utf8'));
  const providerKey = env[modelProvider?.envKey];
  if (!providerKey) throw new Error(`Set ${modelProvider?.envKey} in this server's environment to the endpoint key.`);
  return { modelProvider, providerKey };
}
function withControl(database, operation) {
  const control = new FactoryControl(database);
  try { return operation(control); } finally { control.close(); }
}
function boardExtras(database) {
  return withControl(database, control => {
    const unread = unreadCounts(control.db);
    const workflow = control.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_tasks'").get() ? new FactoryWorkflow(database, { control }) : null;
    const checklists = workflow ? Object.fromEntries(workflow.listTasks().filter(task => task.checklist).map(task => [task.taskId, task.checklist.summary])) : {};
    const total = control.db.prepare('SELECT count(*) AS n FROM messages').get().n;
    return { unread, checklists, total, changes: latestChanges(control.db) };
  });
}

/** Releases the tasks whose time limit passed, so the supervisor never watches a task past its limit. */
function enforceLimits(database) {
  withControl(database, control => {
    if (control.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_limit_state'").get()) new FactoryWorkflow(database, { control }).enforceLimits();
  });
}

/**
 * One connection to a local board, bound to `actor` (root by default): its tools, its instructions, and `call`, which
 * runs a tool with the same checks as factory-mcp. `cwd` is the agent's folder (relative paths and hand-ins are read
 * from it); `workers` the LocalWorkers of the board.
 */
export function localBoard(database, { actor = 'root', allowedScopes = ['development'], cwd = process.cwd(), env = process.env, workers } = {}) {
  if (typeof database !== 'string' || !database.trim()) throw new TypeError('database path is required');
  if (!ACTOR.test(actor)) throw new TypeError('actor must be root or an agent id');
  if (!isAbsolute(cwd)) throw new TypeError('cwd must be an absolute path');
  const board = resolve(database), factory = new Factory(board);
  const team = workers ?? new LocalWorkers(board, { env });
  const workflowTool = (name, args) => callLocalWorkflowTool(board, name, args, { actor, allowedScopes, cwd });
  async function teamNow() {
    enforceLimits(board);
    const { tasks } = await callLocalWorkflowTool(board, 'factory_workflow', { action: 'list' }, { actor: 'root', allowedScopes, cwd });
    const { unread, total } = boardExtras(board);
    return {
      tasks: tasks.map(task => ({ taskId: task.taskId, assignee: task.assignee, reviewerId: task.reviewerId, status: task.status, candidate: task.candidate?.id ?? null,
        ...(task.review ? { review: { accepted: task.review.accepted, findings: task.review.findings.length } } : {}),
        ...(task.checklist ? { checklist: task.checklist.summary } : {}) })),
      workers: team.list({ lines: 1 }).map(worker => ({ agentId: worker.agentId, state: worker.state, turns: worker.turns, ...(worker.reason ? { reason: worker.reason } : {}), ...(worker.error ? { error: worker.error } : {}) })),
      ...(total ? { messages: { sent: total, unread: Object.fromEntries(Object.entries(unread).filter(([, count]) => count > 0)) } } : {}),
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
    factory_status: () => {
      const { unread, checklists, changes } = boardExtras(board), status = factory.status();
      // The text each task has now, not the one it was given out with.
      const tasks = status.tasks.map(task => changes.has(task.id) ? { ...task, specification: { ...asChanged(task.specification, changes.get(task.id)), workflow: asChanged(task.specification.workflow, changes.get(task.id)) } } : task);
      return { ...status, tasks, ...(Object.keys(checklists).length ? { checklists } : {}),
        ...(Object.values(unread).some(Boolean) ? { unreadMessages: Object.fromEntries(Object.entries(unread).filter(([, count]) => count > 0)) } : {}) };
    },
    factory_pause: () => factory.pause(),
    factory_resume: () => factory.resume(),
    factory_start_worker: ({ agentId, provider, instructions, cwd: folder, model, endpointFile }) =>
      team.start({ agentId, provider, instructions, cwd: here(cwd, folder), model, ...selfHosted(cwd, env, endpointFile) }),
    factory_workers: ({ agentId, lines }) => ({ workers: team.list({ agentId, lines }) }),
    factory_stop_worker: ({ agentId }) => team.stop(agentId),
    factory_wait: ({ seconds }) => waitForChange(seconds),
    factory_message: args => withControl(board, control => sendTeamMessage(control, actor, args)),
    factory_inbox: args => withControl(board, control => readTeamInbox(control, actor, args)),
  };
  const tools = localBoardTools(actor);
  return {
    actor, database: board, cwd, tools, instructions: localBoardInstructions(board, actor),
    /** Runs one tool as this connection's actor. Throws an Error with a `code` when the board refuses. */
    async call(name, args = {}) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Tool arguments are an object.');
      if (actor !== 'root' && methods[name] && !AGENT_TOOLS.has(name)) throw Object.assign(new Error('Only the supervisor may mutate legacy controller administration.'), { code: 'SUPERVISOR_ONLY' });
      if (methods[name]) return methods[name](args);
      if (!localWorkflowTools.some(tool => tool.name === name)) throw Object.assign(new Error('Unknown tool.'), { code: 'UNKNOWN_TOOL' });
      const result = await workflowTool(name, args);
      // "What is mine to do now" also says how many messages are waiting.
      if (name === 'factory_workflow' && args.action === 'next') {
        const unread = boardExtras(board).unread[actor] ?? 0;
        if (unread) return { ...result, unreadMessages: unread, hint: 'Read them with factory_inbox.' };
      }
      return result;
    },
  };
}
