// flujo-factory/work-parts (flujo-app/FACTORY#31): cutting who-needs-whom into parts, the part ledger, re-checks and one
// budget for all parts. The partition and budget tests come from Greenswarm (engines/test/parts-partition.test.mjs,
// parts-money.test.mjs), where this code plans jobs of up to 500,000 objects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { components, csrOf, partition, waves, dependencyWaves, PartLedger, fileLedgerStore, memoryLedgerStore,
  shareFor, budgetState, ledgerShare, budgetText } from '../src/work-parts/index.mjs';
import { tempDir } from './support/temp-dir.mjs';

const graphOf = (n, links) => {
  const lists = Array.from({ length: n }, () => []);
  for (const [a, b] of links) lists[a].push(b);
  return csrOf(lists.map((l) => Int32Array.from(l)));
};
const opts = (n, more = {}) => ({ size: new Float64Array(n).fill(1000), key: Array.from({ length: n }, (_, i) => `k${String(i).padStart(6, '0')}`), ...more });

test('nodes that need each other are found, also in long circles', () => {
  const g = graphOf(6, [[0, 1], [1, 2], [2, 0], [3, 4], [4, 5]]);
  const { comp, count } = components(g);
  assert.equal(count, 4);
  assert.equal(comp[0], comp[1]);
  assert.equal(comp[1], comp[2]);
  assert.notEqual(comp[3], comp[4]);
  assert.ok(comp[5] < comp[4] && comp[4] < comp[3], 'what is needed comes first');
});

test('a circle that fits stays in one part', () => {
  const links = [[0, 1], [1, 2], [2, 0]];
  for (let i = 3; i < 40; i++) links.push([i, i + 1 < 40 ? i + 1 : 3]);
  const g = graphOf(50, links);
  const r = partition(g, opts(50, { maxObjects: 40 }));
  assert.equal(r.partOf[0], r.partOf[1]);
  assert.equal(r.partOf[1], r.partOf[2]);
  for (let i = 3; i < 40; i++) assert.equal(r.partOf[i], r.partOf[3], 'the 37 nodes of the long circle');
});

test('one huge circle is cut up: every node once, no part too large', () => {
  const n = 5000;
  const links = [];
  for (let i = 0; i < n; i++) {
    links.push([i, (i + 1) % n]);
    links.push([i, (i * 7 + 3) % n]);
  }
  const g = graphOf(n, links);
  const r = partition(g, opts(n, { maxObjects: 100 }));
  const sizes = new Map();
  for (let i = 0; i < n; i++) sizes.set(r.partOf[i], (sizes.get(r.partOf[i]) || 0) + 1);
  assert.equal([...sizes.values()].reduce((a, b) => a + b, 0), n);
  assert.ok(Math.max(...sizes.values()) <= 100, 'the limit holds');
  assert.equal(r.count, sizes.size);
  assert.ok(r.count < 120, `parts stay about full: ${r.count}`);
  assert.equal(r.stats.objectsInCirclesTooLarge, n);
});

test('the size limit also holds in summed size, and size and key are optional', () => {
  const n = 100;
  const g = graphOf(n, []);
  const r = partition(g, { size: new Float64Array(n).fill(1000), key: Array.from({ length: n }, (_, i) => String(i)), maxObjects: 100, maxBytes: 10000 });
  assert.equal(r.count, 10);
  assert.equal(partition(g, { maxObjects: 25 }).count, 4);
  assert.throws(() => partition(g, { size: new Float64Array(3) }), /one entry per node/);
});

test('a shared node goes first and does not glue its users together', () => {
  const n = 200;
  const links = [];
  for (let i = 1; i < n; i++) links.push([i, 0]);
  for (let i = 1; i < 99; i++) links.push([i, i + 1]);
  for (let i = 100; i < 199; i++) links.push([i, i + 1]);
  const g = graphOf(n, links);
  const r = partition(g, opts(n, { maxObjects: 100, hubUsers: 50 }));
  const hub = r.partOf[0];
  assert.equal(r.foundation[hub], 1);
  const { wave } = waves(g, r.partOf, r.count, r.foundation);
  assert.equal(wave[hub], 1);
  assert.ok(wave[r.partOf[10]] > 1 && wave[r.partOf[150]] > 1);
  assert.notEqual(r.partOf[10], r.partOf[150]);
});

test('parts that need each other share a wave, and the order follows the links', () => {
  const g = graphOf(4, [[0, 1], [1, 0], [2, 0], [3, 2]]);
  const partOf = Int32Array.from([0, 1, 2, 3]);
  const { wave, waves: count } = waves(g, partOf, 4, new Uint8Array(4));
  assert.equal(wave[0], wave[1]);
  assert.equal(wave[2], wave[0] + 1);
  assert.equal(wave[3], wave[2] + 1);
  assert.equal(count, 3);
});

test('the same input gives the same parts', () => {
  const n = 2000;
  const links = [];
  for (let i = 0; i < n; i++) links.push([i, (i * 13 + 5) % n], [i, (i * 31 + 11) % n]);
  const g = graphOf(n, links);
  const a = partition(g, opts(n, { maxObjects: 50 }));
  const b = partition(g, opts(n, { maxObjects: 50 }));
  assert.deepEqual([...a.partOf], [...b.partOf]);
});

test('a short list of named items: waves from what each needs, circles and unknown names found', () => {
  const r = dependencyWaves([{ id: 'ui', dependsOn: ['api', 'copy'] }, { id: 'api', dependsOn: ['schema'] }, { id: 'schema' }, { id: 'copy' }]);
  assert.deepEqual(Object.fromEntries(r.wave), { ui: 3, api: 2, schema: 1, copy: 1 });
  assert.equal(r.waves, 3);
  assert.deepEqual(r.cycles, []);
  const loop = dependencyWaves([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['c', 'x'] }]);
  assert.deepEqual(loop.cycles.map((ids) => ids.sort()), [['a', 'b'], ['c']]);
  assert.equal(loop.wave.get('a'), loop.wave.get('b'));
  assert.deepEqual(loop.unknown, [{ id: 'c', needs: 'x' }]);
});

const PLAN = { job: 'guide', stages: ['prepared', 'written', 'checked'],
  parts: [{ id: 'intro' }, { id: 'setup', dependsOn: ['intro'] }, { id: 'usage', dependsOn: ['setup'] }, { id: 'faq', dependsOn: ['intro'] }] };

test('the ledger keeps one record per part in a folder; a restart goes on from the last finished stage', () => {
  const dir = tempDir('factory-work-parts-ledger-');
  let clock = 1000;
  const ledger = PartLedger.create(fileLedgerStore(dir), PLAN, { clock: () => clock });
  assert.deepEqual(ledger.ids(), ['intro', 'setup', 'faq', 'usage'], 'by wave, then as planned');
  assert.deepEqual(ledger.plan.parts.map((part) => part.wave), [1, 2, 3, 2]);
  assert.deepEqual(ledger.ready(), ['intro']);
  assert.deepEqual(readdirSync(join(dir, 'parts')).sort(), ['faq.json', 'intro.json', 'setup.json', 'usage.json']);

  ledger.start('intro', { at: clock });
  ledger.stage('intro', 'prepared');
  assert.throws(() => ledger.stage('intro', 'prepared'), /already finished prepared/);
  assert.throws(() => ledger.stage('intro', 'published'), /not a stage of this plan/);
  // a power cut: a new ledger on the same folder sees the part where it was
  const again = new PartLedger(fileLedgerStore(dir));
  assert.equal(again.part('intro').status, 'running');
  assert.equal(again.nextStage('intro'), 'written');
  again.stage('intro', 'written');
  again.stage('intro', 'checked');
  assert.equal(again.nextStage('intro'), null);
  clock = 5000;
  assert.deepEqual(again.finish('intro', { output: 'intro-v1', at: clock }).stale, []);
  assert.deepEqual(again.ready(), ['setup', 'faq']);
  assert.ok(!readdirSync(join(dir, 'parts')).some((name) => name.includes('.next')), 'nothing half-written is left');

  // making the same plan again finds the ledger as it is; another plan is refused once a part started
  assert.equal(PartLedger.create(fileLedgerStore(dir), PLAN).part('intro').status, 'done');
  assert.throws(() => PartLedger.create(fileLedgerStore(dir), { ...PLAN, parts: PLAN.parts.slice(0, 2) }, { replace: true }), /never changes once a part has started/);
  assert.throws(() => PartLedger.create(memoryLedgerStore(), { parts: [{ id: 'a', dependsOn: ['nope'] }] }), /needs nope, which is not in the plan/);
  assert.throws(() => again.start('intro'), /finished; it cannot start again now/);
});

test('re-checks are incremental: a new version of what a part read marks it, the same version does not', () => {
  const ledger = PartLedger.create(memoryLedgerStore(), PLAN);
  ledger.start('intro');
  ledger.finish('intro', { output: 'intro-v1' });
  for (const id of ['setup', 'faq']) {
    ledger.start(id, { inputs: ledger.inputsOf(id) });
    ledger.finish(id, { output: `${id}-v1` });
  }
  ledger.start('usage', { inputs: { ...ledger.inputsOf('usage'), 'docs/style.md': 'style-1' } });
  ledger.finish('usage', { output: 'usage-v1' });
  assert.ok(ledger.complete());

  // intro is done again and comes out the same: nothing else needs a check (early cutoff)
  ledger.retry('intro', { reason: 'the reviewer of the whole asked for it' });
  ledger.start('intro');
  assert.deepEqual(ledger.finish('intro', { output: 'intro-v1' }).stale, []);
  // a different result marks the parts that read the old one, and only those
  ledger.retry('intro');
  ledger.start('intro');
  assert.deepEqual(ledger.finish('intro', { output: 'intro-v2' }).stale.sort(), ['faq', 'setup']);
  assert.equal(ledger.part('usage').status, 'done', 'usage read setup, not intro');
  assert.deepEqual(ledger.ready(), ['setup', 'faq']);
  // a re-checked part that comes out different passes the check on to what read it
  ledger.start('setup', { inputs: ledger.inputsOf('setup') });
  assert.deepEqual(ledger.finish('setup', { output: 'setup-v2' }).stale, ['usage']);
  // something outside the parts changed: the caller says so
  assert.deepEqual(ledger.delivered('docs/style.md', 'style-1'), []);
  assert.deepEqual(ledger.delivered('docs/style.md', 'style-2'), ['usage']);
  assert.deepEqual(ledger.part('usage').staleBecause, ['setup', 'docs/style.md']);
});

test('a part whose input changed while it worked needs a new check at once; a failed part is tried again alone', () => {
  const ledger = PartLedger.create(memoryLedgerStore(), PLAN);
  ledger.start('intro');
  ledger.finish('intro', { output: 'intro-v1' });
  ledger.start('faq', { inputs: ledger.inputsOf('faq') });
  ledger.start('setup', { inputs: ledger.inputsOf('setup') });
  ledger.retry('intro');
  ledger.start('intro');
  ledger.finish('intro', { output: 'intro-v2' });
  const { state, stale } = ledger.finish('faq', { output: 'faq-v1' });
  assert.equal(state.status, 'needs-check');
  assert.deepEqual(stale, ['faq']);
  assert.deepEqual(state.staleBecause, ['intro']);

  ledger.fail('setup', { reason: 'no hand-in after 3 hours', spent: { minutes: 180 } });
  assert.deepEqual(ledger.counts(), { planned: 1, running: 0, done: 1, 'needs-check': 1, failed: 1, dropped: 0 });
  assert.deepEqual(ledger.ready(), ['faq'], 'a failed part waits for its retry');
  assert.deepEqual(ledger.ready({ statuses: ['planned', 'needs-check', 'failed'] }), ['setup', 'faq']);
  ledger.start('setup', { inputs: ledger.inputsOf('setup') });
  assert.equal(ledger.part('setup').attempt, 2);
  assert.equal(ledger.part('setup').why, 'another try');
  assert.deepEqual(ledger.part('setup').history.map((h) => [h.attempt, h.outcome, h.reason]), [[1, 'failed', 'no hand-in after 3 hours']]);
  assert.equal(ledger.part('usage').status, 'planned', 'what depends on it only waits');
});

test('one budget for all parts: each may spend its share of what is left, with what is running held', () => {
  const r = shareFor({ limits: { gpu: 30 }, spent: { gpu: 10 }, reserved: { gpu: 5 }, slots: 3, waiting: 20 });
  assert.equal(r.share.gpu, 5, '15 left between 3 places');
  assert.equal(shareFor({ limits: { gpu: 30 }, spent: { gpu: 0 }, reserved: {}, slots: 3, waiting: 1 }).share.gpu, 30, 'the last part may use all that is left');
  const refused = shareFor({ limits: { gpu: 30, workers: 5 }, spent: { gpu: 29.5, workers: 1 }, reserved: {}, slots: 1, waiting: 4, floor: { gpu: 1 } });
  assert.deepEqual(refused, { refused: 'gpu', left: 0.5, cap: 30 });
  assert.equal(shareFor({ limits: { usd: 10 }, spent: { usd: 10 } }).refused, 'usd', 'nothing left is refused without a floor');
  assert.deepEqual(shareFor({ limits: {}, spent: {}, reserved: {}, slots: 2, waiting: 9 }), { share: {} });

  const ledger = PartLedger.create(memoryLedgerStore(), PLAN);
  const limits = { minutes: 240 };
  const first = ledgerShare(ledger, limits, { slots: 2 });
  assert.equal(first.share.minutes, 120, 'four parts wait, two places');
  ledger.start('intro', { reserve: { minutes: 120 } });
  assert.equal(ledgerShare(ledger, limits, { slots: 1 }).share.minutes, 120, 'what intro holds is set aside');
  ledger.finish('intro', { output: 'i', spent: { minutes: 30 } });
  assert.deepEqual(ledger.totals(), { spent: { minutes: 30 }, reserved: {} });
  assert.equal(ledgerShare(ledger, limits, { slots: 3 }).share.minutes, 70);
  const state = budgetState(limits, ledger.totals());
  assert.deepEqual(state, { minutes: { limit: 240, spent: 30, reserved: 0, left: 210 } });
  assert.equal(budgetText(state), '30 of 240 minutes used, 210 left');
});

test('an input that changes while a part works on it is remembered: the part needs a new check when it finishes', () => {
  const ledger = PartLedger.create(memoryLedgerStore(), { parts: [{ id: 'usage' }] });
  const read = { inputs: { 'docs/style.md': 'style-1' } };
  ledger.start('usage', read);
  assert.deepEqual(ledger.delivered('docs/style.md', 'style-2'), [], 'a running part is not marked yet');
  assert.equal(ledger.part('usage').status, 'running');
  const { state, stale } = ledger.finish('usage', { output: 'usage-1' });
  assert.deepEqual([state.status, state.staleBecause, stale], ['needs-check', ['docs/style.md'], ['usage']]);
  assert.equal('changed' in ledger.part('usage'), false);
  // Back to what the part read: nothing to check.
  ledger.start('usage', read);
  ledger.delivered('docs/style.md', 'style-2'); ledger.delivered('docs/style.md', 'style-1');
  assert.equal(ledger.finish('usage', { output: 'usage-2' }).state.status, 'done');
  // A try that failed takes its changes with it: the next one reads the new version.
  ledger.retry('usage'); ledger.start('usage', read); ledger.delivered('docs/style.md', 'style-2'); ledger.fail('usage', { reason: 'x' });
  ledger.start('usage', { inputs: { 'docs/style.md': 'style-2' } });
  assert.equal(ledger.finish('usage', { output: 'usage-3' }).state.status, 'done');
});

test('part ids that differ only in upper and lower case are refused in a new plan; a ledger that has them still opens', () => {
  const parts = [{ id: 'Readme' }, { id: 'readme' }];
  assert.throws(() => PartLedger.create(memoryLedgerStore(), { parts }), /Readme and readme differ only in upper and lower case/);
  const store = memoryLedgerStore();
  PartLedger.create(store, { parts: [{ id: 'a' }] });
  store.writePlan({ ...store.readPlan(), parts: parts.map(part => ({ ...part, dependsOn: [], wave: 1 })) });
  assert.deepEqual(new PartLedger(store).ids(), ['Readme', 'readme']);
});
