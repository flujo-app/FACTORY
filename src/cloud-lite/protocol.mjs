import { createHash, randomBytes } from 'node:crypto';
import { validateModelProvider, requireFleetApi, WORKER_PROGRAM_APIS } from '../model-provider.mjs';
import { validateMcpServers } from './mcp-servers.mjs';

export { validateModelProvider };

export const secret = () => randomBytes(32).toString('hex');
export const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export function validateCloudLitePlan(input) {
  if (!input || typeof input !== 'object') throw new TypeError('A cloud lite-worker plan is required.');
  const plan = { cpuKind: 'shared', cpus: 2, memoryMb: 4096, diskGb: 20, machines: 1,
    agentsPerMachine: 10, region: 'iad', ...(input.workerProgram === 'claude' ? { model: 'opus', subagentModel: 'sonnet' } : input.workerProgram === 'flujo' ? {} : { model: 'gpt-6.1-sol', subagentModel: 'gpt-6-luna' }), reasoningEffort: 'medium', ...input };
  if (plan.workerProgram !== undefined && !Object.hasOwn(WORKER_PROGRAM_APIS, plan.workerProgram)) throw new TypeError(`workerProgram must be one of ${Object.keys(WORKER_PROGRAM_APIS).join(', ')}.`);
  for (const name of ['runId', 'app']) if (!/^[a-z][a-z0-9-]{2,62}$/.test(plan[name] ?? '')) throw new TypeError(`Invalid ${name}.`);
  if (!['shared', 'performance'].includes(plan.cpuKind)) throw new TypeError('Invalid cpuKind.');
  for (const name of ['cpus', 'memoryMb', 'diskGb', 'machines', 'agentsPerMachine']) {
    if (!Number.isSafeInteger(plan[name]) || plan[name] < 1) throw new TypeError(`${name} must be a positive integer.`);
  }
  if (plan.memoryMb % 256) throw new TypeError('memoryMb must be a multiple of 256.');
  if (!/^[a-z]{3}$/.test(plan.region)) throw new TypeError('Invalid region.');
  if (plan.network !== undefined && !/^[a-z][a-z0-9-]{2,62}$/.test(plan.network)) throw new TypeError('Invalid network.');
  if (plan.existingApp !== undefined && typeof plan.existingApp !== 'boolean') throw new TypeError('existingApp must be true or false.');
  if (plan.existingApp && plan.network !== undefined) throw new TypeError('An existing app keeps its own network; leave out network.');
  if (plan.repository !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(plan.repository)) throw new TypeError('Optional repository must be a GitHub owner/repository.');
  if (typeof plan.goal !== 'string' || !plan.goal.trim()) throw new TypeError('A goal is required.');
  if (plan.workflow !== undefined && plan.workflow !== 'verified-v1') throw new TypeError('Unsupported workflow profile.');
  if (plan.workflow && plan.agentsPerMachine < 3) throw new TypeError('Verified workflows require a coordinator, implementer and independent verifier.');
  if (plan.repositoryRevision !== undefined && (!plan.repository || !/^[0-9a-f]{40}$/.test(plan.repositoryRevision))) throw new TypeError('repositoryRevision requires a repository and immutable commit.');
  if(plan.collection){
    const url=new URL(plan.collection.url);
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new TypeError('Use an archive URL without credentials.');
    if(plan.collection.intervalMs!==undefined&&(!Number.isSafeInteger(plan.collection.intervalMs)||plan.collection.intervalMs<1000))throw new TypeError('Collection interval must be at least 1000 ms.');
  }
  if(plan.shutdown){
    if(!plan.collection || typeof plan.shutdown.deadlineUtc!=='string' || !Number.isFinite(Date.parse(plan.shutdown.deadlineUtc)))throw new TypeError('Automatic deadline shutdown requires evidence collection and an explicit UTC deadline.');
  }
  if (plan.reasoningEffort !== undefined && !REASONING_EFFORT.test(plan.reasoningEffort ?? '')) throw new TypeError('reasoningEffort must be one short lowercase word, such as low, medium, high or xhigh.');
  if (plan.modelProvider !== undefined) {
    validateModelProvider(plan.modelProvider);
    // Codex talks to custom providers through the Responses API, Claude Code through the Messages API.
    requireFleetApi(plan.modelProvider, plan.workerProgram ?? 'codex');
    if (['claude', 'flujo'].includes(plan.workerProgram) && !plan.modelProvider.model && !input.model) throw new TypeError('Select the served model name.');
    // A served model may accept only some efforts (vLLM answers 400 to the others). FLUJO workers do not send one.
    const efforts = plan.modelProvider.efforts;
    if (efforts && plan.workerProgram !== 'flujo' && plan.reasoningEffort !== undefined && !efforts.includes(plan.reasoningEffort)) {
      throw new TypeError(`The model accepts the reasoning efforts ${efforts.join(', ')}; choose one of them instead of ${plan.reasoningEffort}.`);
    }
  }
  if (plan.flujo !== undefined && plan.workerProgram !== 'flujo') throw new TypeError('The flujo settings belong to FLUJO worker plans.');
  if (plan.workerProgram === 'flujo') {
    validateFlujoSettings(plan);
    if (plan.model && !plan.subagentModel) plan.subagentModel = plan.model;
  }
  if (plan.supervision !== undefined && !['autonomous', 'operator'].includes(plan.supervision)) throw new TypeError('supervision must be autonomous or operator.');
  if (plan.sandbox !== undefined && !CODEX_SANDBOXES.includes(plan.sandbox)) throw new TypeError(`sandbox must be one of ${CODEX_SANDBOXES.join(', ')}.`);
  for (const name of ['boardTools', 'traceDeltas']) if (plan[name] !== undefined && typeof plan[name] !== 'boolean') throw new TypeError(`${name} must be true or false.`);
  if (plan.workflow && (plan.supervision === 'operator' || plan.boardTools === false)) throw new TypeError('Verified workflows need automatic wakes and the board tools.');
  if (plan.monitorIntervalMs !== undefined && (!Number.isSafeInteger(plan.monitorIntervalMs) || plan.monitorIntervalMs < 1000)) throw new TypeError('monitorIntervalMs must be at least 1000.');
  if (plan.agentInstructions !== undefined && (typeof plan.agentInstructions !== 'string' || !plan.agentInstructions.trim())) throw new TypeError('agentInstructions must be non-empty text.');
  if (plan.mcpServers !== undefined) {
    if (plan.workerProgram === 'flujo') throw new TypeError('mcpServers is not available for FLUJO workers yet; they use flujo.servers.');
    validateMcpServers(plan.mcpServers);
  }
  if (plan.prepare !== undefined) {
    const prepare = plan.prepare;
    if (!prepare || typeof prepare !== 'object' || !Array.isArray(prepare.argv) || !prepare.argv.length || prepare.argv.some(arg => typeof arg !== 'string' || !arg))
      throw new TypeError('prepare needs a non-empty argv list of strings.');
    if (prepare.spec !== undefined && (!prepare.spec || typeof prepare.spec !== 'object' || Array.isArray(prepare.spec))) throw new TypeError('prepare.spec must be an object.');
    if (prepare.timeoutMs !== undefined && (!Number.isSafeInteger(prepare.timeoutMs) || prepare.timeoutMs < 1000)) throw new TypeError('prepare.timeoutMs must be at least 1000.');
  }
  return plan;
}
const REASONING_EFFORT = /^[a-z]{1,20}$/;
/** The plan settings a running fleet may change without a new run (see FactoryCloudLiteFleet.updatePlan). */
export const PLAN_UPDATES = Object.freeze(['reasoningEffort', 'modelProvider']);
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
/**
 * What makes a fleet the same fleet across restarts. Three settings are not part of it: a model provider's endpoint
 * (a fleet may move to another endpoint serving the same model: a shared pool, more replicas, a new address), so only
 * the served model's name counts; the reasoning effort, which each turn sends anew; and the number of machines, since
 * a running fleet can grow (FactoryCloudLiteFleet.grow). A fleet never shrinks: whoever compares identities also
 * refuses fewer machines. Key order does not count.
 */
export function planIdentity(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  const { reasoningEffort, machines, ...identity } = plan;
  if (identity.modelProvider) identity.modelProvider = { model: identity.modelProvider.model };
  return canonical(identity);
}
export const CODEX_SANDBOXES = ['danger-full-access', 'workspace-write', 'read-only'];
/** The bundled tool servers a FLUJO worker may use. The FLUJO control server stays off: it can install and edit flows. */
export const FLUJO_SERVERS = ['bash', 'filesystem', 'browser'];
function validateFlujoSettings(plan) {
  // FLUJO has no subscription login to broker; its models are stored records with their own key.
  if (!plan.modelProvider) throw new TypeError('FLUJO workers need a modelProvider.');
  if (plan.sandbox !== undefined && plan.sandbox !== 'danger-full-access') throw new TypeError('FLUJO workers run with full access on their Machine; choose danger-full-access.');
  const { teamConcurrency, agentTurns, leadTurns, servers } = plan.flujo ?? {};
  if (plan.flujo !== undefined && (!plan.flujo || typeof plan.flujo !== 'object' || Array.isArray(plan.flujo))) throw new TypeError('flujo must be an object.');
  if (teamConcurrency !== undefined && (!Number.isSafeInteger(teamConcurrency) || teamConcurrency < 1 || teamConcurrency > 9)) throw new TypeError('flujo.teamConcurrency must be from 1 to 9.');
  if (agentTurns !== undefined && (!Number.isSafeInteger(agentTurns) || agentTurns < 1 || agentTurns > 200)) throw new TypeError('flujo.agentTurns must be from 1 to 200.');
  if (leadTurns !== undefined && (!Number.isSafeInteger(leadTurns) || leadTurns < 1 || leadTurns > 600)) throw new TypeError('flujo.leadTurns must be from 1 to 600.');
  if (servers !== undefined && (!Array.isArray(servers) || !servers.length || new Set(servers).size !== servers.length || servers.some(name => !FLUJO_SERVERS.includes(name)))) throw new TypeError(`flujo.servers must list ${FLUJO_SERVERS.join(', ')}.`);
}
export function agentInventory(plan) {
  return Array.from({ length: plan.machines }, (_, machine) => Array.from({ length: plan.agentsPerMachine }, (_, agent) => ({
    id: `m${machine}-a${agent}`, machine: `m${machine}`, role: agent === 0 ? 'orchestrator' : 'subagent',
    parentId: agent === 0 ? 'root' : `m${machine}-a0`,
  }))).flat();
}
export function canMessage(sender, recipient) {
  return sender.machine === recipient.machine || sender.role === 'orchestrator' && recipient.role === 'orchestrator';
}
export function redact(value, secrets = []) {
  let raw = JSON.stringify(value);
  for (const credential of secrets.filter(x => typeof x === 'string' && x.length >= 8)) {
    raw = raw.split(JSON.stringify(credential).slice(1, -1)).join('[REDACTED]');
  }
  raw = raw.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[REDACTED]');
  return JSON.parse(raw);
}
export function machineConfig(plan, { image, volumeId, index, environment }) {
  return {
    image, env: environment,
    guest: { cpu_kind: plan.cpuKind, cpus: plan.cpus, memory_mb: plan.memoryMb },
    mounts: [{ volume: volumeId, path: '/data' }],
    metadata: { 'factory.run': plan.runId, 'factory.machine': `m${index}`, 'factory.runtime': `${plan.workerProgram ?? 'codex'}-lite` },
    restart: { policy: 'no' },
    // Same private topology as flujo-cloud: host connects using its owned proxy;
    // remote Codex sessions use the coordinator's exact Fly private Machine DNS.
    services: [],
  };
}
