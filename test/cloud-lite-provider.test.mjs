import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateCloudLitePlan, secret, hash, agentInventory } from '../src/cloud-lite/protocol.mjs';
import { CloudLiteBoard } from '../src/cloud-lite/board.mjs';
import { cloudLiteBootstrap } from '../src/cloud-lite/bootstrap.mjs';
import { FactoryCloudLiteFleet, RUNTIME_SETTINGS_COMMAND } from '../src/cloud-lite/fleet.mjs';
import { codexEnvironment, isStreamingDelta, nativeAgentConfig, providerConfigToml, runPrepareHook } from '../src/cloud-lite/runtime.mjs';
import { tempDir } from './support/temp-dir.mjs';

const fresh = () => tempDir('factory-cloud-lite-provider-');
// A self-hosted model with its real context window and an earlier compaction point.
const provider = () => ({ id: 'selfhosted', name: 'Self-hosted model', envKey: 'SELF_HOSTED_MODEL_KEY', model: 'served-model',
  baseUrls: ['https://model-a.example.test/v1', 'https://model-b.example.test/v1'], contextWindow: 262144, autoCompactTokenLimit: 80000 });
const plan = (extra = {}) => validateCloudLitePlan({ runId: 'provider-test', app: 'factory-provider-test', repository: 'example/project',
  goal: 'Work on operator jobs', machines: 2, agentsPerMachine: 3, model: 'served-model', subagentModel: 'served-model', modelProvider: provider(), ...extra });
// Assembled at run time so no key-shaped literal appears in the source.
const fixtureDeployKey = () => ['-----BEGIN', 'OPENSSH PRIVATE KEY-----\nfixture-only\n-----END', 'OPENSSH PRIVATE KEY-----\n'].join(' ');

test('plan validation accepts a self-hosted provider and operator settings and rejects unsafe values', () => {
  const valid = plan({ supervision: 'operator', sandbox: 'workspace-write', boardTools: false, monitorIntervalMs: 4000, traceDeltas: false,
    agentInstructions: 'Wait for operator jobs.', prepare: { argv: ['node', 'prepare.mjs'], spec: { team: 1 }, timeoutMs: 60000 } });
  assert.equal(valid.modelProvider.contextWindow, 262144);
  assert.equal('supervision' in plan(), false, 'new settings add no defaults to existing fleet bindings');
  const rejects = [
    { modelProvider: { ...provider(), baseUrls: ['http://model.example.test/v1'] } },
    { modelProvider: { ...provider(), baseUrls: ['https://user:pass@model.example.test/v1'] } },
    { modelProvider: { ...provider(), baseUrls: ['https://model.example.test/v1?key=x'] } },
    { modelProvider: { ...provider(), baseUrls: [] } },
    { modelProvider: { ...provider(), envKey: 'PATH' } },
    { modelProvider: { ...provider(), envKey: 'lower_case' } },
    { modelProvider: { ...provider(), id: 'Bad Id' } },
    { modelProvider: { ...provider(), contextWindow: 999 } },
    { modelProvider: { ...provider(), autoCompactTokenLimit: 262144 } },
    { modelProvider: { ...provider(), requestMaxRetries: 101 } },
    { supervision: 'manual' }, { sandbox: 'none' }, { boardTools: 'no' }, { traceDeltas: 1 }, { monitorIntervalMs: 999 },
    { agentInstructions: ' ' }, { prepare: { argv: [] } }, { prepare: { argv: ['node', 7] } }, { prepare: { argv: ['node'], spec: [] } },
    { workflow: 'verified-v1', supervision: 'operator' }, { workflow: 'verified-v1', boardTools: false },
  ];
  for (const extra of rejects) assert.throws(() => plan(extra), TypeError, JSON.stringify(extra));
});

test('provider Codex configuration spreads machines over endpoints and never contains the key', () => {
  const p = plan({ reasoningEffort: 'high' }); const key = secret();
  const first = providerConfigToml(p, 0); const second = providerConfigToml(p, 1); const third = providerConfigToml(p, 2);
  assert.match(first, /^model = "served-model"$/m);
  assert.match(first, /^model_provider = "selfhosted"$/m);
  assert.match(first, /^model_reasoning_effort = "high"$/m);
  assert.match(first, /^model_context_window = 262144$/m);
  assert.match(first, /^model_auto_compact_token_limit = 80000$/m);
  assert.match(first, /^\[model_providers\.selfhosted\]$/m);
  assert.match(first, /^env_key = "SELF_HOSTED_MODEL_KEY"$/m);
  assert.match(first, /^wire_api = "responses"$/m);
  assert.match(first, /^\[shell_environment_policy\]\ninherit = "core"$/m);
  assert.doesNotMatch(first, /forced_login_method|chatgpt/);
  assert.match(first, /base_url = "https:\/\/model-a\.example\.test\/v1"/);
  assert.match(second, /base_url = "https:\/\/model-b\.example\.test\/v1"/);
  assert.match(third, /base_url = "https:\/\/model-a\.example\.test\/v1"/);
  assert.equal(first.includes(key), false);
  const env = codexEnvironment({ plan: p, home: '/data/codex', providerKey: key, path: '/usr/bin' });
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/data', CODEX_HOME: '/data/codex', GIT_TERMINAL_PROMPT: '0', SELF_HOSTED_MODEL_KEY: key });
  const githubToken = secret();
  assert.equal(codexEnvironment({ plan: plan({ modelProvider: undefined }), home: '/h', githubToken }).GH_TOKEN, githubToken);
  assert.equal('GH_TOKEN' in codexEnvironment({ plan: p, home: '/h', githubToken, deployKey: fixtureDeployKey(), providerKey: key }), false);
});

test('agent sessions keep board tools and full access by default and narrow them on request', () => {
  const board = { command: 'node', args: ['proxy.mjs'], env: { FACTORY_BOARD_URL: 'http://board', FACTORY_BOARD_TOKEN: 'agent-token' } };
  const standard = nativeAgentConfig({ plan: plan({ modelProvider: undefined }), directory: '/data/worktrees/m0-a1', board });
  assert.equal(standard.sandbox, 'danger-full-access');
  assert.deepEqual(standard.config.mcp_servers.factory, { ...board, env: { ...board.env, FACTORY_WORKTREE: '/data/worktrees/m0-a1' }, required: true });
  assert.equal('sandbox_workspace_write.writable_roots' in standard.config, false);
  const narrowed = nativeAgentConfig({ plan: plan({ supervision: 'operator', sandbox: 'workspace-write', boardTools: false }),
    slot: { cwd: '/data/work/a1', writableRoots: ['/data/scratch'] }, directory: '/data/work/a1', board });
  assert.equal(narrowed.sandbox, 'workspace-write');
  assert.equal('mcp_servers' in narrowed.config, false);
  assert.deepEqual(narrowed.config['sandbox_workspace_write.writable_roots'], ['/data/scratch']);
  assert.equal(narrowed.config['sandbox_workspace_write.network_access'], false);
  assert.equal(narrowed.config['features.multi_agent'], false);
});

test('streaming deltas are recognized so traces keep only state-bearing notifications', () => {
  for (const method of ['item/agentMessage/delta', 'item/reasoning/textDelta', 'item/commandExecution/outputDelta', 'account/rateLimits/updated']) assert.equal(isStreamingDelta(method), true, method);
  for (const method of ['item/completed', 'turn/completed', 'thread/started', 'thread/tokenUsage/updated', undefined]) assert.equal(isStreamingDelta(method), false, String(method));
});

test('prepare hook receives its spec and machine index and must return an absolute workspace per agent', async () => {
  const stateDirectory = fresh(); const repositoryDirectory = fresh();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, FACTORY_CLOUD_BOOTSTRAP_B64: 'must-not-reach-the-hook' };
  const script = `const fs=require('node:fs');const spec=JSON.parse(fs.readFileSync(process.env.FACTORY_PREPARE_SPEC,'utf8'));
console.log('preparing', process.env.FACTORY_BOOTSTRAP_PROBE ?? process.env.FACTORY_CLOUD_BOOTSTRAP_B64 ?? 'clean');
console.log(JSON.stringify({agents:Array.from({length:spec.slots},(_,i)=>({cwd:'/work/m'+process.env.FACTORY_MACHINE_INDEX+'/a'+i,writableRoots:['/scratch'],instructions:spec.team+' member '+i}))}));`;
  const p = plan({ prepare: { argv: [process.execPath, '-e', script], spec: { slots: 3, team: 'blue' } } });
  const result = await runPrepareHook({ plan: p, index: 1, repositoryDirectory, env, stateDirectory });
  assert.deepEqual(result.agents.map(agent => agent.cwd), ['/work/m1/a0', '/work/m1/a1', '/work/m1/a2']);
  assert.equal(result.agents[2].instructions, 'blue member 2');
  assert.deepEqual(JSON.parse(readFileSync(join(stateDirectory, 'prepare-spec.json'), 'utf8')), { slots: 3, team: 'blue' });
  assert.match(readFileSync(join(stateDirectory, 'prepare.log'), 'utf8'), /preparing clean/);
  const wrongCount = plan({ prepare: { argv: [process.execPath, '-e', script], spec: { slots: 2, team: 'blue' } } });
  await assert.rejects(runPrepareHook({ plan: wrongCount, index: 0, repositoryDirectory, env, stateDirectory }), /absolute cwd for every agent slot/);
  const relative = plan({ prepare: { argv: [process.execPath, '-e', 'console.log(JSON.stringify({agents:[{cwd:"a"},{cwd:"b"},{cwd:"c"}]}))'] } });
  await assert.rejects(runPrepareHook({ plan: relative, index: 0, repositoryDirectory, env, stateDirectory }), /absolute cwd/);
  const failing = plan({ prepare: { argv: [process.execPath, '-e', 'console.error("broken input"); process.exit(3)'] } });
  await assert.rejects(runPrepareHook({ plan: failing, index: 0, repositoryDirectory, env, stateDirectory }), /Prepare hook failed/);
  assert.match(readFileSync(join(stateDirectory, 'prepare.log'), 'utf8'), /broken input/);
});

function providerInfrastructure(calls, { failVolumes } = {}) {
  const machines = [];
  return {
    run: async (args, options = {}) => {
      calls.push({ args, input: options.input });
      if (args[0] === 'volumes') { if (failVolumes) throw new Error(failVolumes()); return JSON.stringify({ id: `vol_${machines.length}` }); }
      if (args[0] === 'machine') return JSON.stringify(machines);
      return '';
    },
    buildMachineConfig: () => ({ init: { cmd: ['upstream-runtime'] }, services: [] }),
    createMachine: async ({ name, config }) => { const machine = { id: `machine-${machines.length}`, name, config }; machines.push(machine); return machine; },
  };
}
const image = 'ghcr.io/example/worker@sha256:' + 'a'.repeat(64);

test('a model provider replaces the subscription broker and a deploy key replaces the GitHub token', async () => {
  const calls = []; const providerKey = secret(); const deployKey = fixtureDeployKey();
  const fleet = new FactoryCloudLiteFleet({ directory: fresh(), infrastructure: providerInfrastructure(calls) });
  await assert.rejects(fleet.deploy(plan(), { image, deployKey }), /needs its API key/);
  await assert.rejects(new FactoryCloudLiteFleet({ directory: fresh(), infrastructure: providerInfrastructure([]) })
    .deploy(plan({ modelProvider: undefined }), { image, deployKey }), /subscription auth broker/);
  await assert.rejects(fleet.deploy(plan(), { image, providerKey, deployKey: 'not a key' }), /private SSH key/);
  await assert.rejects(fleet.deploy(plan({ repository: undefined }), { image, providerKey, deployKey }), /private SSH key/);
  const result = await fleet.deploy(plan(), { image, providerKey, deployKey });
  assert.equal(result.machines.length, 2);
  const staged = calls.find(call => call.args[0] === 'secrets');
  const config = JSON.parse(Buffer.from(staged.input.trim().split('=').slice(1).join('='), 'base64').toString());
  assert.deepEqual(config.initialAuth, {});
  assert.equal(config.githubToken, undefined);
  assert.equal(config.providerKey, providerKey);
  assert.equal(config.deployKey, deployKey);
  assert.equal(config.plan.modelProvider.envKey, 'SELF_HOSTED_MODEL_KEY');
  const journal = readFileSync(join(fleet.directory, 'fleet.json'), 'utf8');
  assert.equal(journal.includes(providerKey), false); assert.equal(journal.includes('fixture-only'), false);
  const bootstrap = cloudLiteBootstrap('b'.repeat(64));
  assert.match(bootstrap, /openssh-client/);
  assert.match(bootstrap, /repositoryRevision && !config\.deployKey/);
});

test('provider and deploy keys are redacted from uncertain provider outcomes', async () => {
  const providerKey = secret(); const deployKey = fixtureDeployKey(); const directory = fresh();
  const fleet = new FactoryCloudLiteFleet({ directory, infrastructure: providerInfrastructure([], { failVolumes: () => `volume failed near ${providerKey} and ${deployKey}` }) });
  await assert.rejects(fleet.deploy(plan(), { image, providerKey, deployKey }));
  const journal = readFileSync(join(directory, 'fleet.json'), 'utf8');
  assert.match(journal, /\[REDACTED\]/);
  assert.equal(journal.includes(providerKey), false); assert.equal(journal.includes('fixture-only'), false);
});

test('a provider fleet observes without a subscription refresh', async () => {
  const directory = fresh();
  const fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
  writeFileSync(join(directory, 'observation.json'), '{broken');
  const order = [];
  fleet.request = async path => { order.push(path); if (path === '/operator/status') return { traceSequence: 0, agents: [], refreshRequested: true }; throw new Error(`Unexpected ${path}`); };
  await assert.rejects(fleet.observe(), SyntaxError);
  assert.deepEqual(order, ['/operator/status']);
});

test('a Fly fleet refuses a model server on the deploying computer before anything is recorded', async () => {
  for (const url of ['http://host.docker.internal:11434/v1', 'http://localhost:11434/v1']) {
    const calls = [];
    const fleet = new FactoryCloudLiteFleet({ directory: fresh(), infrastructure: providerInfrastructure(calls) });
    await assert.rejects(fleet.deploy({ ...plan(), modelProvider: { ...provider(), baseUrls: [url] } }, { image, providerKey: secret(), deployKey: fixtureDeployKey() }), /cannot be reached from Fly machines/);
    assert.equal(calls.length, 0); assert.equal(fleet.state, null);
  }
});

test('a plan keeps to the reasoning efforts its model lists', () => {
  const listed = { ...provider(), efforts: ['low', 'high', 'xhigh'] };
  assert.equal(plan({ modelProvider: listed, reasoningEffort: 'xhigh' }).reasoningEffort, 'xhigh');
  // The default, medium, is not one of them: refused here instead of a 400 from the model on every turn.
  assert.throws(() => plan({ modelProvider: listed }), /accepts the reasoning efforts low, high, xhigh; choose one of them instead of medium/);
  assert.throws(() => plan({ modelProvider: listed, reasoningEffort: 'max' }), TypeError);
  // FLUJO workers send no effort; a provider without a list takes any effort word, as before.
  assert.equal(plan({ workerProgram: 'flujo', modelProvider: listed }).reasoningEffort, 'medium');
  assert.equal(plan({ reasoningEffort: 'max' }).reasoningEffort, 'max');
  assert.equal(plan({ modelProvider: { ...provider(), efforts: null } }).modelProvider.efforts, null);
  for (const efforts of [[], 'high', ['High'], [7], Array(17).fill('low')]) assert.throws(() => plan({ modelProvider: { ...provider(), efforts } }), /modelProvider\.efforts/, JSON.stringify(efforts));
  for (const reasoningEffort of ['', 'HIGH', 'x high', null, 3]) assert.throws(() => plan({ reasoningEffort }), /reasoningEffort must be/, JSON.stringify(reasoningEffort));
});

/**
 * A Fly that keeps its machines (states and settings) and the staged secrets. A started machine that is updated
 * replaces itself and reads as started again a moment later (after `replacing` lists), as on Fly.
 */
/**
 * Fly as the fleet meets it. Every `secrets import` makes a new version of the app's secrets; flyctl remembers on this
 * computer the version it last set (`remembered`), and a machine update or create loads that version. Another flyctl
 * on the same account rewrites that memory from an older copy: `lose` drops the next so many of these writes.
 */
function fakeFly({ replacing = 1 } = {}) {
  const state = { machines: [], staged: [], versions: [], remembered: -1, lose: 0, syncs: 0, syncFails: false, calls: [], updates: [], failUpdate: null, replacing };
  const value = (args, name) => args[args.indexOf(name) + 1];
  const remember = () => { if (state.lose > 0) state.lose--; else state.remembered = state.versions.length - 1; };
  const run = async (args, options = {}) => {
    state.calls.push(args);
    const [noun, verb] = args;
    if (noun === 'secrets' && verb === 'import') { state.staged.push(options.input); state.versions.push(options.input.trim().split('=').slice(1).join('=')); remember(); return ''; }
    if (noun === 'secrets' && verb === 'sync') { if (state.syncFails) throw new Error('unknown command "sync" for "flyctl secrets"'); state.syncs++; remember(); return ''; }
    if (noun === 'machine' && verb === 'exec' && args[3] === RUNTIME_SETTINGS_COMMAND) {
      const machine = state.machines.find(item => item.id === args[2]);
      const seen = machine.state !== 'started' ? { runtime: 'starting' } : { runtime: 'running', settingsSha256: hash(machine.secret),
        reasoningEffort: JSON.parse(Buffer.from(machine.secret, 'base64').toString()).plan.reasoningEffort };
      return `Connecting...\nFACTORY_RUNTIME_SETTINGS ${JSON.stringify(seen)}\n`;
    }
    if (noun === 'volumes') return JSON.stringify({ id: `vol_${state.calls.filter(call => call[0] === 'volumes').length}` });
    if (noun === 'machine' && verb === 'list') {
      const listed = JSON.stringify(state.machines.map(({ settling, ...machine }) => machine));
      for (const machine of state.machines) if (machine.state === 'replacing' && --machine.settling <= 0) machine.state = 'started';
      return listed;
    }
    if (noun === 'machine' && verb === 'update') {
      const machine = state.machines.find(item => item.id === args[2]);
      const skipStart = args.includes('--skip-start');
      state.updates.push({ id: machine.id, skipStart, othersReplacing: state.machines.filter(item => item.state === 'replacing').length,
        files: args.flatMap((arg, index) => arg === '--file-local' ? [args[index + 1].split('=')[0]] : []) });
      if (state.failUpdate?.(machine)) throw new Error('The provider refused this update.');
      machine.config = JSON.parse(readFileSync(value(args, '--machine-config'), 'utf8'));
      machine.secret = state.versions[state.remembered];
      if (!skipStart) { machine.state = 'replacing'; machine.settling = state.replacing; }
      return '';
    }
    return '';
  };
  const infrastructure = { run, buildMachineConfig: () => ({ init: { cmd: ['upstream-runtime'] }, services: [] }),
    createMachine: async ({ name, config }) => { const { files, ...kept } = config; state.machines.push({ id: `machine${state.machines.length}`, name, state: 'started', config: structuredClone(kept), secret: state.versions[state.remembered] }); } };
  return { state, infrastructure };
}
const settingsOf = input => JSON.parse(Buffer.from(input.trim().slice('FACTORY_CLOUD_BOOTSTRAP_B64='.length), 'base64').toString());
/** The reasoning effort in the secret a machine booted with. */
const effortOf = value => JSON.parse(Buffer.from(value, 'base64').toString()).plan.reasoningEffort;

async function deployedOnFly({ replacing } = {}) {
  const fly = fakeFly({ replacing }); const directory = fresh(); const providerKey = secret(); const deployKey = fixtureDeployKey();
  const bundlePath = join(directory, 'sdk.tgz'); writeFileSync(bundlePath, 'sdk-bytes');
  const fleet = new FactoryCloudLiteFleet({ directory: join(directory, 'fleet'), infrastructure: fly.infrastructure });
  const modelProvider = { ...provider(), efforts: ['low', 'high', 'xhigh'] };
  const deployed = await fleet.deploy(plan({ modelProvider, reasoningEffort: 'high', machines: 3, agentsPerMachine: 2 }), { image, bundlePath, providerKey, deployKey });
  return { fly, fleet, deployed, modelProvider, keys: { bundlePath, providerKey, deployKey } };
}

test('a running fleet moves to another reasoning effort without a new run: same machines, credentials and board', async () => {
  const { fly, fleet, deployed, modelProvider, keys } = await deployedOnFly();
  const credentialsFile = join(fleet.directory, 'credentials.json'), credentialsBefore = readFileSync(credentialsFile, 'utf8');
  const { credentials, operatorToken } = JSON.parse(credentialsBefore);
  const [m0, m1, m2] = deployed.machines.map(machine => machine.id);
  fly.state.machines[1].state = 'stopped';
  // Everything is checked before anything reaches the provider or the journal.
  const sent = fly.state.calls.length;
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'medium' }, keys), /accepts the reasoning efforts low, high, xhigh/);
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'max' }, keys), /accepts the reasoning efforts/);
  await assert.rejects(fleet.updatePlan({ goal: 'Another goal' }, keys), /change only its reasoningEffort and modelProvider; goal needs a new run/);
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'xhigh', machines: 4 }, keys), /machines needs a new run/);
  await assert.rejects(fleet.updatePlan({ modelProvider: { ...modelProvider, model: 'other-model' } }, keys), /keeps its served model/);
  await assert.rejects(fleet.updatePlan({ modelProvider: undefined }, keys), /keeps its served model/);
  await assert.rejects(fleet.updatePlan({}, keys), /Name the settings to change/);
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, providerKey: undefined }), /needs its API key/);
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, bundlePath: undefined }), /absolute SDK tarball/);
  assert.equal(fly.state.calls.length, sent, 'nothing reached the provider');
  const journal = JSON.parse(readFileSync(join(fleet.directory, 'fleet.json'), 'utf8'));
  assert.equal(journal.plan.reasoningEffort, 'high'); assert.equal(journal.planUpdate, undefined);

  const events = []; fleet.onEvent = event => events.push(event.type);
  const result = await fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, pollMs: 1 });
  assert.deepEqual(result, { updated: 3, confirmed: 2, stopped: 1, digest: hash(fleet.state.plan), bundleSha256: hash('sdk-bytes'), reasoningEffort: 'xhigh' });
  const staged = settingsOf(fly.state.staged.at(-1));
  assert.equal(staged.plan.reasoningEffort, 'xhigh');
  assert.deepEqual(staged.credentials, credentials); assert.equal(staged.operatorToken, operatorToken);
  assert.equal(staged.providerKey, keys.providerKey); assert.equal(staged.deployKey, keys.deployKey); assert.deepEqual(staged.initialAuth, {});
  // Workers first and the board's machine last, each running again before the next; the stopped worker stays stopped.
  assert.deepEqual(fly.state.updates.map(update => [update.id, update.skipStart, update.othersReplacing]), [[m1, true, 0], [m2, false, 0], [m0, false, 0]]);
  assert.deepEqual(fly.state.updates[0].files, ['/tmp/factory-sdk.tgz', '/opt/factory-bootstrap.sh']);
  // flyctl is told to remember the latest secrets right before every machine update, and each running machine's runtime
  // is asked which settings it started with.
  const sent2 = fly.state.calls.slice(sent).map(call => call.slice(0, 2).join(' ')).filter(call => /^(secrets|machine (update|exec))/.test(call));
  assert.deepEqual(sent2, ['secrets import', 'secrets sync', 'machine update', 'secrets sync', 'machine update', 'machine exec', 'secrets sync', 'machine update', 'machine exec']);
  assert.deepEqual(fly.state.machines.map(machine => effortOf(machine.secret)), ['xhigh', 'xhigh', 'xhigh']);
  assert.deepEqual(fly.state.machines.map(machine => machine.state), ['started', 'stopped', 'started']);
  // Same run, machines, volumes and credentials.
  assert.deepEqual(fleet.state.machines, deployed.machines);
  assert.equal(readFileSync(credentialsFile, 'utf8'), credentialsBefore);
  for (const [index, machine] of fly.state.machines.entries()) {
    assert.equal(machine.config.metadata['factory.run'], 'provider-test'); assert.equal(machine.config.metadata['factory.machine'], `m${index}`);
    assert.equal(machine.config.metadata['factory.plan'], result.digest); assert.deepEqual(machine.config.mounts, [{ volume: deployed.machines[index].volumeId, path: '/data' }]);
  }
  assert.equal(fleet.state.plan.runId, 'provider-test'); assert.equal(fleet.state.status, 'provisioned'); assert.ok(fleet.state.planUpdate.completedAt);
  assert.deepEqual(events.filter(type => type.startsWith('plan.')), ['plan.update_started', 'plan.staged', 'plan.machine_updated', 'plan.machine_updated', 'plan.machine_confirmed', 'plan.machine_updated', 'plan.machine_confirmed', 'plan.updated']);
  // The board on m0 takes the staged plan as the same fleet, with its credentials.
  const database = join(fresh(), 'board.sqlite');
  new CloudLiteBoard(database, { plan: deployed.plan, credentials }).close();
  const board = new CloudLiteBoard(database, { plan: staged.plan, credentials });
  try { assert.equal(board.snapshot().plan.reasoningEffort, 'xhigh'); assert.equal(board.authenticate(credentials['m2-a1']).id, 'm2-a1'); } finally { board.close(); }
  // The same call again changes nothing; another endpoint of the same model is the same kind of change.
  const calls = fly.state.calls.length;
  assert.equal((await fleet.updatePlan({ reasoningEffort: 'xhigh' }, keys)).unchanged, true);
  assert.equal(fly.state.calls.length, calls);
  const moved = await fleet.updatePlan({ modelProvider: { ...modelProvider, baseUrls: ['https://shared-pool.example.test/v1'] } }, { ...keys, pollMs: 1 });
  assert.equal(moved.updated, 3);
  assert.deepEqual(settingsOf(fly.state.staged.at(-1)).plan.modelProvider.baseUrls, ['https://shared-pool.example.test/v1']);
  assert.equal(settingsOf(fly.state.staged.at(-1)).plan.reasoningEffort, 'xhigh');
  assert.equal(JSON.stringify(JSON.parse(readFileSync(join(fleet.directory, 'fleet.json'), 'utf8'))).includes(keys.providerKey), false);
});

test('a plan update that stops part way is finished by calling it again', async () => {
  const { fly, fleet, deployed, keys } = await deployedOnFly({ replacing: Infinity });
  const [m0, m1, m2] = deployed.machines.map(machine => machine.id);
  // m1 does not come back in time: the update stops there and says what to do.
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, timeoutMs: 1000, pollMs: 50 }), /did not run again within 1 seconds.*call updatePlan again/);
  assert.equal(fleet.state.plan.reasoningEffort, 'xhigh'); assert.equal(fleet.state.planUpdate.completedAt, undefined);
  assert.deepEqual(fly.state.updates.map(update => update.id), [m1]);
  for (const machine of fly.state.machines) machine.state = 'started';
  fly.state.replacing = 1;
  // The provider refuses the board machine's update once.
  fly.state.failUpdate = machine => machine.id === m0 && !fly.state.failedOnce && (fly.state.failedOnce = true);
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, timeoutMs: 5000, pollMs: 1 }), /refused this update/);
  assert.deepEqual(fly.state.updates.map(update => update.id), [m1, m2, m0]);
  const result = await fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, timeoutMs: 5000, pollMs: 1 });
  // Only the machine still on the old settings is updated; the settings are staged again each time.
  assert.equal(result.updated, 1);
  assert.deepEqual(fly.state.updates.map(update => update.id), [m1, m2, m0, m0]);
  assert.equal(fly.state.staged.length, 4);
  assert.ok(fleet.state.planUpdate.completedAt);
  assert.ok(fly.state.machines.every(machine => machine.config.metadata['factory.plan'] === result.digest));
});

test('a machine that boots with an older secret is updated again until its runtime shows the new settings', async () => {
  const { fly, fleet, deployed, keys } = await deployedOnFly();
  const [m0, m1, m2] = deployed.machines.map(machine => machine.id);
  // Another flyctl on the same account rewrites flyctl's memory twice: right after the staging, and after m1's first sync.
  fly.state.lose = 2;
  const events = []; fleet.onEvent = event => events.push(event);
  const result = await fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, pollMs: 1 });
  assert.deepEqual([result.updated, result.confirmed, result.stopped], [3, 3, 0]);
  // m1 booted with the old secret, so it was updated a second time; the others once.
  assert.deepEqual(fly.state.updates.map(update => update.id), [m1, m1, m2, m0]);
  assert.deepEqual(events.filter(event => event.type === 'plan.machine_settings_old').map(event => event.body), [{ machineId: m1, attempt: 1, reasoningEffort: 'high' }]);
  assert.deepEqual(events.filter(event => event.type === 'plan.machine_confirmed').map(event => event.body), [m1, m2, m0].map(machineId => ({ machineId, reasoningEffort: 'xhigh' })));
  assert.deepEqual(fly.state.machines.map(machine => effortOf(machine.secret)), ['xhigh', 'xhigh', 'xhigh']);
  assert.deepEqual(Object.values(fleet.state.planUpdate.done), ['running', 'running', 'running']);
});

test('an update an earlier FACTORY counted as done is checked, and only machines still on the old settings restart', async () => {
  const { fly, fleet, deployed, keys } = await deployedOnFly();
  const [m0, m1, m2] = deployed.machines.map(machine => machine.id);
  // What FACTORY 04fea53 left on a fleet whose staged version flyctl forgot: the journal and every machine's metadata
  // say xhigh and done, but each machine booted with the old secret.
  const journalPath = join(fleet.directory, 'fleet.json'), journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  journal.plan = validateCloudLitePlan({ ...journal.plan, reasoningEffort: 'xhigh' });
  const digest = hash(journal.plan), bundleSha256 = hash('sdk-bytes'), at = new Date().toISOString();
  journal.bundleSha256 = bundleSha256;
  journal.planUpdate = { digest, bundleSha256, changes: ['reasoningEffort'], startedAt: at, stagedAt: at, completedAt: at };
  writeFileSync(journalPath, JSON.stringify(journal));
  for (const machine of fly.state.machines) Object.assign(machine.config.metadata, { 'factory.plan': digest, 'factory.bundle': bundleSha256 });
  assert.deepEqual(fly.state.machines.map(machine => effortOf(machine.secret)), ['high', 'high', 'high']);
  const events = []; fleet.onEvent = event => events.push(event);
  const repaired = await fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, pollMs: 1 });
  assert.equal(repaired.unchanged, undefined);
  assert.deepEqual([repaired.updated, repaired.confirmed, repaired.digest], [3, 3, digest]);
  assert.deepEqual(events.filter(event => event.type === 'plan.machine_settings_old').map(event => [event.body.machineId, event.body.reasoningEffort]), [[m1, 'high'], [m2, 'high'], [m0, 'high']]);
  assert.deepEqual(fly.state.updates.map(update => update.id), [m1, m2, m0]);
  assert.deepEqual(fly.state.machines.map(machine => effortOf(machine.secret)), ['xhigh', 'xhigh', 'xhigh']);
  // Now that every machine has shown it, the same call changes nothing.
  const calls = fly.state.calls.length;
  assert.equal((await fleet.updatePlan({ reasoningEffort: 'xhigh' }, keys)).unchanged, true);
  assert.equal(fly.state.calls.length, calls);
  // A fleet whose machines already run the new settings is only checked: no machine restarts.
  const checkedJournal = JSON.parse(readFileSync(journalPath, 'utf8'));
  delete checkedJournal.planUpdate.done; delete checkedJournal.planUpdate.settingsSha256;
  writeFileSync(journalPath, JSON.stringify(checkedJournal));
  const checked = await fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, pollMs: 1 });
  assert.deepEqual([checked.updated, checked.confirmed], [0, 3]);
  assert.equal(fly.state.updates.length, 3);
});

test('a machine that keeps booting with an older secret stops the update with a clear message, and the same call finishes later', async () => {
  const { fly, fleet, deployed, keys } = await deployedOnFly();
  const [m0, m1, m2] = deployed.machines.map(machine => machine.id);
  // flyctl forgets every version it sets, and it is too old to sync.
  fly.state.lose = Infinity; fly.state.syncFails = true;
  const events = []; fleet.onEvent = event => events.push(event.type);
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, pollMs: 1 }),
    /still starts with older settings \(reasoning effort high\) after 3 updates.*call updatePlan again with the same settings/);
  assert.deepEqual(fly.state.updates.map(update => update.id), [m1, m1, m1]);
  assert.equal(fleet.state.planUpdate.completedAt, undefined);
  assert.equal(events.filter(type => type === 'secrets.sync_failed').length, 3);
  fly.state.lose = 0; fly.state.syncFails = false;
  const result = await fleet.updatePlan({ reasoningEffort: 'xhigh' }, { ...keys, pollMs: 1 });
  assert.deepEqual([result.updated, result.confirmed], [3, 3]);
  assert.deepEqual(fly.state.updates.map(update => update.id), [m1, m1, m1, m1, m2, m0]);
  assert.deepEqual(fly.state.machines.map(machine => effortOf(machine.secret)), ['xhigh', 'xhigh', 'xhigh']);
});

async function grownOnFly({ machines = 2, replacing } = {}) {
  const fly = fakeFly({ replacing }); const directory = fresh(); const providerKey = secret(); const deployKey = fixtureDeployKey();
  const bundlePath = join(directory, 'sdk.tgz'); writeFileSync(bundlePath, 'sdk-bytes');
  const fleet = new FactoryCloudLiteFleet({ directory: join(directory, 'fleet'), infrastructure: fly.infrastructure });
  const input = plan({ machines, agentsPerMachine: 2 });
  const deployed = await fleet.deploy(input, { image, bundlePath, providerKey, deployKey });
  return { fly, fleet, deployed, input, keys: { bundlePath, providerKey, deployKey } };
}

test('a running fleet grows from 2 to 4 machines: m0 and m1 keep running with their credentials, m2 and m3 join the same board', async () => {
  const { fly, fleet, deployed, input, keys } = await grownOnFly();
  const credentialsFile = join(fleet.directory, 'credentials.json');
  const before = JSON.parse(readFileSync(credentialsFile, 'utf8'));
  const [m0, m1] = deployed.machines.map(machine => machine.id);
  // The board on m0 as it runs before the grow, with a registered session.
  const database = join(fresh(), 'board.sqlite');
  const session = '0b8f8d0e-6c4b-4a52-9d1f-1f7b8e0c2a31';
  const first = new CloudLiteBoard(database, { plan: deployed.plan, credentials: before.credentials });
  first.registerSession('m1-a1', session); first.close();

  // Everything is checked before anything reaches the provider or the journal.
  const sent = fly.state.calls.length;
  await assert.rejects(fleet.grow({ machines: 1 }, keys), /has 2 machines and does not shrink to 1; stop the machines/);
  await assert.rejects(fleet.grow({ machines: 4, agentsPerMachine: 3 }, keys), /grows only in machines; agentsPerMachine stays/);
  await assert.rejects(fleet.grow({ machines: 4, goal: 'Another goal' }, keys), /grows only in machines; goal stays/);
  await assert.rejects(fleet.grow({ machines: 2.5 }, keys), /positive whole number/);
  await assert.rejects(fleet.grow(4, keys), /grow\(\{ machines \}\)/);
  await assert.rejects(fleet.grow({ machines: 4 }, { ...keys, bundlePath: undefined }), /absolute SDK tarball/);
  await assert.rejects(fleet.grow({ machines: 4 }, { ...keys, providerKey: undefined }), /needs its API key/);
  await assert.rejects(fleet.updatePlan({ machines: 4 }, keys), /machines needs a new run/);
  await assert.rejects(fleet.deploy({ ...input, machines: 4 }, { image, ...keys }), /has 2 machines\. Add machines to the running fleet with grow\(\{ machines: 4 \}\)/);
  await assert.rejects(fleet.deploy({ ...input, goal: 'Another goal' }, { image, ...keys }), /^Error: Existing fleet binding differs\.$/);
  assert.equal(fly.state.calls.length, sent, 'nothing reached the provider');
  assert.equal(readFileSync(credentialsFile, 'utf8'), JSON.stringify(before));
  assert.equal(JSON.parse(readFileSync(join(fleet.directory, 'fleet.json'), 'utf8')).grow, undefined);

  const events = []; fleet.onEvent = event => events.push(event.type);
  const result = await fleet.grow({ machines: 4 }, { ...keys, pollMs: 1 });
  assert.deepEqual(result, { machines: 4, agents: 8, added: 2, addedMachines: ['factory-provider-test-m2', 'factory-provider-test-m3'],
    updated: 1, confirmed: 3, digest: hash(fleet.state.plan), bundleSha256: hash('sdk-bytes') });
  // Same run and settings, more machines; agentsPerMachine stays.
  assert.deepEqual(fleet.state.plan, { ...deployed.plan, machines: 4 });
  // m0 and m1 are the same machines; m2 and m3 are new, each with its own volume, pointed at m0's board.
  assert.deepEqual(fleet.state.machines.slice(0, 2), deployed.machines);
  assert.deepEqual(fleet.state.machines.map(machine => machine.name), [0, 1, 2, 3].map(index => `factory-provider-test-m${index}`));
  const [, , m2, m3] = fleet.state.machines.map(machine => machine.id);
  assert.equal(new Set(fleet.state.machines.map(machine => machine.volumeId)).size, 4);
  for (const index of [2, 3]) {
    const created = fly.state.machines[index];
    assert.equal(created.config.metadata['factory.run'], 'provider-test'); assert.equal(created.config.metadata['factory.machine'], `m${index}`);
    assert.equal(created.config.env.FACTORY_MACHINE_INDEX, String(index)); assert.equal(created.config.env.FACTORY_BOARD_MACHINE_ID, m0);
    for (const stage of ['volume', 'machine-create']) assert.equal(fleet.state.operations[`m${index}.${stage}`].state, 'succeeded');
  }
  // Credentials: the existing ones stay exactly; each new agent has its own.
  const after = JSON.parse(readFileSync(credentialsFile, 'utf8'));
  assert.equal(after.operatorToken, before.operatorToken);
  for (const [id, token] of Object.entries(before.credentials)) assert.equal(after.credentials[id], token);
  assert.deepEqual(Object.keys(after.credentials).sort(), agentInventory(fleet.state.plan).map(agent => agent.id).sort());
  assert.equal(new Set(Object.values(after.credentials)).size, 8);
  // The boot settings with every credential are staged again; the new machines start with them.
  const staged = settingsOf(fly.state.staged.at(-1));
  assert.equal(staged.plan.machines, 4); assert.deepEqual(staged.credentials, after.credentials); assert.equal(staged.operatorToken, before.operatorToken);
  assert.equal(fly.state.machines[2].secret, fly.state.versions.at(-1)); assert.equal(fly.state.machines[3].secret, fly.state.versions.at(-1));
  // Only m0 restarts, last, so its board enrolls the new agents; m1 is never touched.
  assert.deepEqual(fly.state.updates.map(update => update.id), [m0]);
  assert.equal(fly.state.machines[0].secret, fly.state.versions.at(-1)); assert.notEqual(fly.state.machines[1].secret, fly.state.versions.at(-1));
  const sent2 = fly.state.calls.slice(sent).map(call => call.slice(0, 2).join(' ')).filter(call => /^(secrets|volumes|machine (update|exec))/.test(call));
  assert.deepEqual(sent2, ['secrets import', 'secrets sync', 'volumes create', 'secrets sync', 'volumes create', 'machine exec', 'machine exec', 'secrets sync', 'machine update', 'machine exec']);
  assert.deepEqual(events.filter(type => !type.startsWith('provider.')), ['fleet.grow_started', 'fleet.grow_staged',
    'plan.machine_confirmed', 'plan.machine_confirmed', 'plan.machine_updated', 'plan.machine_confirmed', 'fleet.grown']);
  assert.deepEqual(fleet.state.grow.done, { [m2]: 'running', [m3]: 'running', [m0]: 'running' });
  assert.equal(JSON.stringify(JSON.parse(readFileSync(join(fleet.directory, 'fleet.json'), 'utf8'))).includes(keys.providerKey), false);

  // The board takes the staged plan as the same fleet: old tasks, credentials and sessions stay, the new agents enroll.
  const board = new CloudLiteBoard(database, { plan: staged.plan, credentials: after.credentials });
  try {
    assert.equal(board.snapshot().plan.machines, 4);
    assert.equal(board.authenticate(after.credentials['m3-a1']).id, 'm3-a1');
    assert.equal(board.authenticate(before.credentials['m0-a0']).id, 'm0-a0');
    const inventory = board.inventory();
    assert.equal(inventory.length, 8); assert.equal(inventory.find(agent => agent.id === 'm1-a1').session, session);
    assert.equal(board.control.control().policy.maxCells, 9);
    assert.deepEqual(['m2-a0', 'm2-a1', 'm3-a0', 'm3-a1'].map(id => board.db.prepare('SELECT status FROM cells WHERE id=?').get(id).status), ['ready', 'ready', 'ready', 'ready']);
  } finally { board.close(); }
  // Reopening is a no-op; a smaller fleet, or another setting, is still refused.
  new CloudLiteBoard(database, { plan: staged.plan, credentials: after.credentials }).close();
  assert.throws(() => new CloudLiteBoard(database, { plan: deployed.plan, credentials: before.credentials }), /has 4 machines and does not shrink to 2/);
  assert.throws(() => new CloudLiteBoard(database, { plan: { ...staged.plan, goal: 'Another goal' }, credentials: after.credentials }), /Existing fleet plan differs/);

  // The same call again changes nothing; a smaller fleet is refused; deploy() now takes the grown plan.
  const calls = fly.state.calls.length;
  assert.deepEqual(await fleet.grow({ machines: 4 }, keys), { unchanged: true, machines: 4, agents: 8, added: 0 });
  assert.equal(fly.state.calls.length, calls);
  await assert.rejects(fleet.grow({ machines: 3 }, keys), /does not shrink to 3/);
  await assert.rejects(fleet.deploy(input, { image, ...keys }), /^Error: Existing fleet binding differs\.$/);
  // An effort change after the grow updates all four machines.
  assert.equal((await fleet.updatePlan({ reasoningEffort: 'high' }, { ...keys, pollMs: 1 })).updated, 4);
});

test('a grow that stops part way is finished by calling it again, without creating anything twice', async () => {
  const { fly, fleet, deployed, keys } = await grownOnFly();
  const [m0] = deployed.machines.map(machine => machine.id);
  // The provider refuses the board machine's update once.
  fly.state.failUpdate = machine => machine.id === m0 && !fly.state.failedOnce && (fly.state.failedOnce = true);
  await assert.rejects(fleet.grow({ machines: 4 }, { ...keys, pollMs: 1 }), /refused this update/);
  assert.equal(fleet.state.plan.machines, 4); assert.equal(fleet.state.grow.completedAt, undefined);
  const credentials = readFileSync(join(fleet.directory, 'credentials.json'), 'utf8');
  // While it is unfinished, another size, another bundle and other work on the plan are refused.
  await assert.rejects(fleet.grow({ machines: 5 }, keys), /growing to 4 machines; call grow\(\{ machines: 4 \}\) again/);
  const otherBundle = join(fleet.directory, '..', 'other.tgz'); writeFileSync(otherBundle, 'other-bytes');
  await assert.rejects(fleet.grow({ machines: 4 }, { ...keys, bundlePath: otherBundle }), /growing with another SDK bundle/);
  await assert.rejects(fleet.updatePlan({ reasoningEffort: 'low' }, keys), /growing to 4 machines/);
  await assert.rejects(fleet.deploy({ ...fleet.state.plan }, { image, ...keys }), /growing to 4 machines/);
  assert.equal((await fleet.grow({ machines: 4 }, { ...keys, pollMs: 1 })).added, 2);
  assert.equal(fly.state.calls.filter(call => call[0] === 'volumes').length, 4, 'two volumes at deploy, two at the grow');
  assert.equal(fly.state.machines.length, 4);
  assert.deepEqual(fly.state.updates.map(update => update.id), [m0, m0]);
  assert.equal(readFileSync(join(fleet.directory, 'credentials.json'), 'utf8'), credentials, 'credentials are minted once');
  assert.ok(fleet.state.grow.completedAt);
  assert.equal((await fleet.grow({ machines: 4 }, keys)).unchanged, true);
  // A later grow continues from there.
  const more = await fleet.grow({ machines: 5 }, { ...keys, pollMs: 1 });
  assert.deepEqual([more.added, more.addedMachines, more.agents], [1, ['factory-provider-test-m4'], 10]);
});

test('a new machine that boots with an older secret is updated until it runs with the grown settings', async () => {
  const { fly, fleet } = await grownOnFly();
  // Another flyctl rewrites flyctl's memory right after the staging and once more: m2 is created with the old secret.
  fly.state.lose = 2;
  const keys = { bundlePath: join(fleet.directory, '..', 'sdk.tgz'), providerKey: settingsOf(fly.state.staged[0]).providerKey, deployKey: settingsOf(fly.state.staged[0]).deployKey };
  const events = []; fleet.onEvent = event => events.push(event);
  const result = await fleet.grow({ machines: 3 }, { ...keys, pollMs: 1 });
  assert.equal(result.confirmed, 2);
  const m2 = fleet.state.machines[2].id;
  assert.deepEqual(events.filter(event => event.type === 'plan.machine_settings_old').map(event => event.body.machineId), [m2]);
  assert.ok(fly.state.machines.filter((_, index) => index !== 1).every(machine => machine.secret === fly.state.versions.at(-1)));
});
