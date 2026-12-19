import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { FlujoClient } from '../src/flujo-swarm/flujo-client.mjs';
import { buildFactoryTeamSpecs, CASE_SPECIALISTS_V1, FACTORY_FLOW_NAMES } from '../src/public-sdk.mjs';

test('SAVIA profile builds one lead plus nine local specialist slots without fleet authority claims', () => {
  const specs = buildFactoryTeamSpecs({ model: 'installed-model',
    availableServers: ['filesystem', 'flujo', 'fleet'], specialists: CASE_SPECIALISTS_V1 });
  assert.deepEqual(specs.map(spec => spec.name), [FACTORY_FLOW_NAMES.agent, FACTORY_FLOW_NAMES.team]);
  const agent = specs[0].nodes.find(node => node.key === 'agent');
  const team = specs[1].nodes.find(node => node.key === 'agents');
  assert.equal(team.concurrencyLimit, 9);
  assert.equal(CASE_SPECIALISTS_V1.topologyTarget.workers * (team.concurrencyLimit + 1), 100);
  assert.equal(agent.servers.some(server => server.name === 'fleet'), false);
  assert.equal(JSON.stringify(specs).includes('fleet_delegate'), false);
  assert.match(specs[1].nodes[0].prompt, /independent_verifier/);
});

test('a team can leave out the finish step, and keeps it by default', () => {
  const kept = buildFactoryTeamSpecs({ model: 'installed-model', availableServers: ['filesystem'] });
  assert.equal(kept.every(spec => spec.nodes.some(node => node.type === 'finish')), true);
  assert.equal(kept.every(spec => spec.edges.some(edge => edge.to === 'finish')), true);
  const left = buildFactoryTeamSpecs({ model: 'installed-model', availableServers: ['filesystem'], finishStep: false });
  assert.equal(left.some(spec => spec.nodes.some(node => node.type === 'finish')), false);
  assert.equal(left.some(spec => spec.edges.some(edge => edge.to === 'finish')), false);
  assert.deepEqual(left.map(spec => spec.nodes.find(node => node.type === 'process').prompt.endsWith('End your turn by writing your report as your final message.')), [true, true]);
});

test('missing required specialist tools and invalid concurrency refuse before installation', () => {
  assert.throws(() => buildFactoryTeamSpecs({ model: 'installed-model',
    availableServers: ['flujo'], specialists: CASE_SPECIALISTS_V1 }), /requires connected/);
  assert.throws(() => buildFactoryTeamSpecs({ model: 'installed-model', availableServers: [],
    limits: { concurrency: 10 } }), /concurrency/);
});

test('generic team keeps observed connected tools and one aggregate native gate', () => {
  const inventory = {
    filesystem: ['read_file', 'write_file', 'search'],
    bash: ['run', 'start'],
    browser: ['browser_open', 'browser_snapshot', 'browser_new_capability'],
    flujo: ['read_flow', 'update_flow', 'create_flow', 'future_authoring_tool'],
    github: ['get_issue', 'create_pull_request'],
  };
  const [agent, team] = buildFactoryTeamSpecs({ model: 'installed-model',
    availableServers: Object.keys(inventory), availableTools: inventory,
    limits: { concurrency: 3 }, goalContext: 'Ship one usable product change.',
    environment: { repo: '/workspace/repo', board: 'https://example.test/issues/1' } });
  for (const process of [agent.nodes.find(node => node.key === 'agent'), team.nodes.find(node => node.key === 'lead')]) {
    assert.deepEqual(process.servers, Object.entries(inventory).map(([name, tools]) => ({ name, tools })));
  }
  assert.equal(team.nodes.filter(node => node.type === 'subflow').length, 1);
  assert.equal(team.nodes.find(node => node.type === 'subflow').concurrencyLimit, 3);
  assert.match(team.nodes[0].prompt, /usable product change/);
  assert.match(agent.nodes[0].prompt, /workspace\/repo/);
  assert.throws(() => buildFactoryTeamSpecs({ model: 'installed-model',
    environment: { token: 42 } }), /environment/);
  assert.throws(() => buildFactoryTeamSpecs({ model: 'installed-model',
    availableTools: { github: ['get_issue', 'get_issue'] } }), /Invalid observed tool names/);
});

test('a flow spec FLUJO refuses leaves the saved flow of that name in place', async t => {
  // The answers of FLUJO's own routes: 422 for a spec that makes no flow, 200 without saving, 201 once saved.
  let flows = [{ id: 'old', name: 'Team' }];
  const server = http.createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk;
    const reply = (status, body) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.method === 'GET') return reply(200, flows);
    if (request.method === 'DELETE') { flows = flows.filter(flow => !new URL(request.url, 'http://x').pathname.endsWith('/' + flow.id)); return reply(200, {}); }
    const { spec, save } = JSON.parse(text);
    if (spec.broken === 'no flow') return reply(422, { error: 'The spec could not be compiled into a flow' });
    const flow = { id: 'new', name: spec.name }, errorCount = spec.broken ? 1 : 0, saved = save && !errorCount;
    if (saved) flows.push(flow);
    reply(saved ? 201 : 200, { flow, validation: { errorCount }, saved });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new FlujoClient({ origin: `http://127.0.0.1:${server.address().port}`, workspace: 'work' });
  for (const broken of ['no flow', 'validation']) await assert.rejects(client.saveFlowSpec({ name: 'Team', broken }), /Team did not compile cleanly.*was kept/);
  assert.deepEqual(flows, [{ id: 'old', name: 'Team' }]);
  assert.equal((await client.saveFlowSpec({ name: 'Team' })).id, 'new');
  assert.deepEqual(flows, [{ id: 'new', name: 'Team' }]);
  assert.equal((await client.saveFlowSpec({ name: 'Other' })).name, 'Other', 'a new name needs no check first');
});
