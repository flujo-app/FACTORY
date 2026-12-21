// Issue intake for fleets (flujo-app/FACTORY#136): the rules, the three shared-claims gaps seen live on 13 Dec 2026,
// a whole issue from label to gold with a fake GitHub and board, and a real git clone for the hand-in files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createIssueIntake, pieceOfBranch, plainBranchKeys, taskIdFor, retryTaskIdFor, branchFor, DEFAULT_HELD_PATHS, duplicatePrs, claimsOf, coveredPieces, issueRecords, needsVerify, peerBlocks,
  buildTakenAgain, closesIssue, issuePieces, nextTeam, handInMatcher, gitWorkspace, fileClaims, fileStateStore, memoryStateStore,
  teamsOf, itemDetails, githubCli, fleetBoard,
} from '../src/issue-intake/index.mjs';

const naming = { branchPrefix: 'swarm/', taskPrefix: 'velita-' };
const fleetA = { shard: { of: 2, index: 0 } }, fleetB = { shard: { of: 2, index: 1 } };

/* ---------------- fakes ---------------- */
function fakeGithub(issues = []) {
  const gh = { issues: new Map(issues.map(i => [i.number, { state: 'OPEN', labels: ['swarm'], ...i }])), prs: new Map(), comments: [], statuses: [], nextPr: 100, checksResult: { ok: true }, calls: [] };
  Object.assign(gh, {
    listIssues: async ({ label }) => [...gh.issues.values()].filter(i => i.state === 'OPEN' && i.labels.includes(label)).map(({ number, title, body, url }) => ({ number, title, body, url })),
    viewIssue: async n => ({ state: gh.issues.get(n).state, labels: [...gh.issues.get(n).labels] }),
    listOpenPrs: async () => [...gh.prs.values()].filter(p => p.state === 'OPEN').map(p => ({ number: p.number, branch: p.branch })),
    viewPr: async n => ({ state: gh.prs.get(n).state, mergeable: 'MERGEABLE', head: gh.prs.get(n).sha }),
    createPr: async ({ branch, title, body, labels, draft }) => { const number = gh.nextPr++; gh.prs.set(number, { number, branch, title, body, labels, draft, state: 'OPEN', sha: gh.lastSha }); return { number, url: `https://github.test/pull/${number}` }; },
    mergePr: async (n, sha) => { assert.equal(gh.prs.get(n).sha, sha); gh.prs.get(n).state = 'MERGED'; },
    closePr: async (n, comment) => { gh.prs.get(n).state = 'CLOSED'; gh.calls.push(['closePr', n, comment]); },
    comment: async (n, body) => { gh.comments.push([n, body]); },
    labels: async (n, { add = [], remove = [] }) => { const i = gh.issues.get(n); i.labels = [...new Set([...i.labels.filter(l => !remove.includes(l)), ...add])]; },
    closeIssue: async (n, comment) => { gh.issues.get(n).state = 'CLOSED'; gh.comments.push([n, comment]); },
    setStatus: async (...args) => { gh.statuses.push(args); },
    checks: async () => gh.checksResult,
  });
  return gh;
}
function fakeBoard() {
  const board = { tasks: new Map(), paused: [], messages: [], rejectionsOf: new Map(), files: new Map() };
  Object.assign(board, {
    assign: async args => { if (board.tasks.has(args.taskId)) throw new Error(`task ${args.taskId} already exists`); board.tasks.set(args.taskId, { ...args, status: 'ready' }); },
    pause: async taskId => { board.paused.push(taskId); const t = board.tasks.get(taskId); if (t) t.paused = true; },
    rejections: async taskId => board.rejectionsOf.get(taskId) ?? 0,
    candidateFiles: async id => Object.keys(board.files.get(id) ?? {}).map(path => ({ path })),
    readFile: async (id, path) => board.files.get(id)[path],
    message: async (agent, m) => { board.messages.push([agent, m.text]); },
    /** The reviewer accepts a hand-in of these files. */
    accept(taskId, files, rationale = 'All points met.') {
      const id = `cand-${taskId}`; board.files.set(id, files);
      Object.assign(board.tasks.get(taskId), { status: 'accepted', candidate: { id }, review: { reviewer: 'reviewer', rationale } });
    },
    observation(teams = 2) {
      return { plan: { machines: teams, agentsPerMachine: 4 }, agents: [], workflows: [...board.tasks.values()].map(t => ({ taskId: t.taskId, status: t.status, paused: t.paused, candidate: t.candidate, review: t.review, assignee: t.assignee })) };
    },
  });
  return board;
}
function fakeWorkspace(github) {
  const ws = { staged: [] };
  ws.stage = async ({ branch, patch, isHandIn }) => {
    const changed = patch.split('\n').filter(l => l.startsWith('+++ b/')).map(l => l.slice(6)).filter(p => !isHandIn(p));
    ws.staged.push({ branch, changed });
    return { status: 'ok', changed, lines: 10, discard: async () => {}, commit: async () => { github.lastSha = `sha-${branch}`; return github.lastSha; } };
  };
  return ws;
}
const patchOf = (...paths) => paths.map(p => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -0,0 +1 @@\n+x`).join('\n');
function rig({ issues, settings = {}, teams = 2, store } = {}) {
  const github = fakeGithub(issues), board = fakeBoard(), workspace = fakeWorkspace(github);
  let t = Date.parse('2026-12-13T10:00:00Z');
  const intake = createIssueIntake({ github, board, workspace, label: 'swarm', taskPrefix: 'velita-', branchPrefix: 'swarm/', holdLabel: 'final-review', goldLabel: 'swarm-gold',
    store: store ?? memoryStateStore(), now: () => t, texts: { app: 'Velita' }, ...settings });
  const tick = async () => { t += 60000; return intake.tick({ observation: board.observation(teams) }); };
  return { github, board, workspace, intake, tick, advance: ms => { t += ms; } };
}

/* ---------------- naming and one PR per piece ---------------- */
test('a branch names its piece, whatever tries it took, and only under this fleet\'s prefixes', () => {
  assert.equal(pieceOfBranch('swarm/velita-201', naming), '201');
  assert.equal(pieceOfBranch('swarm/velita-201.a2', naming), '201');
  assert.equal(pieceOfBranch('swarm/velita-101-security-release-tags-undeployed-commit.a2.r2.r2', naming), '101:security-release-tags-undeployed-commit');
  assert.equal(pieceOfBranch('swarm/velita-37-gold.a3.r2', naming), '37:verify');
  assert.equal(pieceOfBranch('swarm/greenswarm-37', naming), null);
  assert.equal(pieceOfBranch('fix/release-tags', naming), null);
  assert.equal(pieceOfBranch(undefined, naming), null);
  assert.equal(pieceOfBranch('swarm/velita-201.x', naming), null, 'a dot is no part of a piece name');
  const piece = { issue: 101, item: 'security-release-tags-undeployed-commit', attempt: 3 };
  assert.equal(taskIdFor('velita-', piece), 'velita-101-security-release-tags-undeployed-commit.a3');
  assert.equal(retryTaskIdFor(taskIdFor('velita-', piece), 2), 'velita-101-security-release-tags-undeployed-commit.a3.r2');
  assert.equal(pieceOfBranch(`swarm/${retryTaskIdFor(taskIdFor('velita-', piece), 2)}`, naming), '101:security-release-tags-undeployed-commit');
  assert.equal(pieceOfBranch(`swarm/${taskIdFor('velita-', { issue: 37, kind: 'verify', attempt: 2 })}`, naming), '37:verify');
});

test('checklist ids that end like a try (a1, a2, fix-r2) stay apart from each other and from fix (FACTORY#168)', () => {
  const body = ['- [ ] **high** · one (`a1`)', '- [ ] **high** · two (`a2`)', '- [ ] **low** · three (`fix`)', '- [ ] **low** · four (`fix-r2`)'].join('\n');
  const { open } = issuePieces({ number: 40, title: 'Review', body });
  const keys = open.map(p => p.key);
  assert.deepEqual(keys, ['40:a1', '40:a2', '40:fix', '40:fix-r2']);
  // Every try of every item maps back to its own item, whatever is known.
  const known = new Set(keys);
  for (const p of open) {
    for (const attempt of [1, 2, 3]) {
      const taskId = taskIdFor('velita-', { ...p, attempt });
      for (const id of [taskId, retryTaskIdFor(taskId, 2)]) {
        assert.equal(pieceOfBranch(branchFor('swarm/', id), naming), p.key, id);
        assert.equal(pieceOfBranch(branchFor('swarm/', id), { ...naming, known }), p.key, id);
      }
    }
  }
  // One open PR per item: none of them is a duplicate of another.
  const prs = open.map((p, i) => ({ number: 300 + i, key: pieceOfBranch(branchFor('swarm/', taskIdFor('velita-', p)), naming) }));
  assert.deepEqual(duplicatePrs(prs), []);
});

test('branches named before FACTORY#168 (-aN, -rN) are still read, using the pieces that are known', () => {
  const known = new Set(['201', '101:security-release-tags-undeployed-commit', '37:verify', '40:a1', '40:fix', '40:fix-r2']);
  const old = { ...naming, known };
  assert.equal(pieceOfBranch('swarm/velita-201-a2', old), '201');
  assert.equal(pieceOfBranch('swarm/velita-101-security-release-tags-undeployed-commit-a2-r2-r2', old), '101:security-release-tags-undeployed-commit');
  assert.equal(pieceOfBranch('swarm/velita-37-gold-a3-r2', old), '37:verify');
  assert.equal(pieceOfBranch('swarm/velita-40-a1', old), '40:a1', 'a known item keeps its name');
  assert.equal(pieceOfBranch('swarm/velita-40-fix-r2', old), '40:fix-r2');
  assert.equal(pieceOfBranch('swarm/velita-40-fix-a2', old), '40:fix', 'the try of a known item');
  // Without knowing the piece, a dash suffix is part of the name: two PRs are never taken for one.
  assert.equal(pieceOfBranch('swarm/velita-201-a2', naming), '201:a2');
  assert.deepEqual([...plainBranchKeys(['swarm/velita-201', 'swarm/velita-40-a1', 'swarm/velita-5.a2', 'other/x'], naming)], ['201', '5']);
});

test('of two open PRs for one piece the newer closes and the oldest stays (the 13 Dec pairs)', () => {
  const keys = { 711: '201', 736: '201', 704: '101:deploy', 741: '101:deploy', 705: '101:tags', 750: '101:tags', 729: '692' };
  const open = Object.entries(keys).map(([number, key]) => ({ number: Number(number), key }));
  assert.deepEqual(duplicatePrs(open).map(d => [d.number, d.keep]).sort((a, b) => a[0] - b[0]), [[736, 711], [741, 704], [750, 705]]);
});

test('a fleet claims every piece it holds, but not one it let go', () => {
  const tasks = { a: { key: '201', status: 'held' }, b: { key: '200', status: 'verified' }, c: { key: '7', status: 'working' }, d: { key: '8', status: 'dropped' }, e: { key: '9', status: 'requeued' } };
  assert.deepEqual(claimsOf(tasks), { 201: 'held', 200: 'verified', 7: 'working' });
});

test('pieces that would end in a second PR are found', () => {
  const building = () => ({ k: { key: '201', issue: 201, status: 'working' } });
  assert.match(coveredPieces(building(), [{ number: 698, key: '201' }], new Map(), fleetB)[0].why, /#698/);
  for (const peer of ['held', 'merged', 'verified', 'ci', 'handed-back', 'already-fixed'])
    assert.equal(coveredPieces(building(), [], new Map([['201', peer]]), fleetA).length, 1, peer);
  // both fleets build it: the owner (odd issue: fleet B) keeps it
  assert.equal(coveredPieces(building(), [], new Map([['201', 'working']]), fleetB).length, 0);
  assert.equal(coveredPieces(building(), [], new Map([['201', 'working']]), fleetA).length, 1);
  const own = { k: { key: '201', issue: 201, status: 'held', pr: 711 } };
  assert.deepEqual(coveredPieces(own, [{ number: 711, key: '201' }], new Map()), []);
  const dup = { k: { key: '201', issue: 201, status: 'held', pr: 736 }, m: { key: '300', issue: 300, status: 'held', pr: 800 } };
  assert.deepEqual(coveredPieces(dup, [{ number: 711, key: '201' }], new Map()).map(c => c.task.key), ['201']);
});

test('hand-in files are told apart from the change', () => {
  const isHandIn = handInMatcher();
  for (const path of ['SWARM.patch', 'SWARM_NOTE.md', 'SWARM_VERIFY.md', 'SWARM_VERIFY-412.md', 'services/mind/SWARM_VERIFY.md', './SWARM.patch']) assert.equal(isHandIn(path), true, path);
  for (const path of ['docs/swarm.md', 'services/mind/src/swarm.ts', 'SWARM_NOTES/a.md', 'e2e/SWARM.patch.ts']) assert.equal(isHandIn(path), false, path);
});

test('a review issue gives one piece per open checklist item, with its details', () => {
  const body = '- [ ] **high** · Token leaks (`token-leak`)\n- [x] **low** · Old note (`old-note`)\n\n<details>\n\n**Token leaks**\n\nSeverity: high\nThe token is logged.\n\n**Old note**\n\nSeverity: low\n</details>';
  const { keys, open } = issuePieces({ number: 101, title: 'Review', body });
  assert.deepEqual(keys, ['101:token-leak', '101:old-note']);
  assert.deepEqual(open.map(p => p.key), ['101:token-leak']);
  assert.match(itemDetails(body, 'token-leak'), /The token is logged/);
  assert.doesNotMatch(itemDetails(body, 'token-leak'), /Old note/);
  assert.deepEqual(issuePieces({ number: 5, title: 'First minute', body: 'Done when ...' }).open.map(p => p.key), ['5']);
});

test('the teams of a fleet follow its machines, so a fleet that grows gets more teams', () => {
  assert.deepEqual(teamsOf({ plan: { machines: 2, agentsPerMachine: 4 } }).map(t => [t.id, t.lead, t.builders]), [[0, 'm0-a0', ['m0-a1', 'm0-a2']], [1, 'm1-a0', ['m1-a1', 'm1-a2']]]);
  assert.deepEqual(teamsOf({ plan: { machines: 2, agentsPerMachine: 4 }, agents: [{ id: 'm0-a0' }, { id: 'm1-a0' }, { id: 'm2-a0' }] }).map(t => t.id), [0, 1, 2]);
  assert.equal(nextTeam({ a: { team: 0, status: 'working' } }, [0, 1], 1), 1);
  assert.equal(nextTeam({}, [0, 1], 1, [0, 1]), 0, 'every team avoided: any team');
  assert.equal(nextTeam({ a: { team: 0, status: 'working' }, b: { team: 1, status: 'review' } }, [0, 1], 1), null);
});

/* ---------------- the three gaps of FACTORY#136 ---------------- */
test('gap 1 (velita#581): a gold check whose fix merged in the other fleet is free for the issue\'s owner', () => {
  assert.equal(peerBlocks('581:verify', 'merged'), false);
  assert.equal(peerBlocks('581:verify', 'working'), true);
  assert.equal(peerBlocks('581:verify', 'verified'), true);
  assert.equal(peerBlocks('581', 'merged'), true, 'built work is never built again');
});

test('gap 1 end to end: fleet B queues the gold check fleet A\'s merged fix needs', async () => {
  const issue = { number: 581, title: 'Glide', body: 'Done when it glides.' };
  const { intake } = rig({ issues: [issue], settings: { verify: true, shard: fleetB.shard, claims: { publish() {}, read: () => new Map([['581', 'merged'], ['581:verify', 'merged']]) } } });
  const { queue } = await intake.tick();
  assert.deepEqual(queue.map(p => [p.key, p.kind]), [['581:verify', 'verify']]);
});

test('gap 2 (velita#99): items the other fleet found already fixed get their gold check from the owner, not a rebuild', async () => {
  const body = ['a', 'b', 'c', 'd'].map(x => `- [ ] **low** · Item ${x} (\`item-${x}\`)`).join('\n');
  const peers = new Map(['a', 'b', 'c', 'd'].map(x => [`99:item-${x}`, 'already-fixed']));
  const tasks = Object.fromEntries(['a', 'b', 'c', 'd'].map(x => [`99:item-${x}`, { key: `99:item-${x}`, issue: 99, item: `item-${x}`, status: 'dropped', team: 1 }]));
  assert.equal(needsVerify(issueRecords(99, tasks, peers), undefined, { verify: true }), true);
  const { intake } = rig({ issues: [{ number: 99, title: 'Review', body }], settings: { verify: true, shard: fleetB.shard, claims: { publish() {}, read: () => peers } },
    store: memoryStateStore({ tasks, archive: [], events: [] }) });
  const { queue } = await intake.tick();
  assert.deepEqual(queue.map(p => p.key), ['99:verify']);
});

test('gap 3 (velita#218): a handed-back gold check labelled again gets a fresh team', async () => {
  const tasks = {
    218: { key: '218', issue: 218, kind: 'build', status: 'merged', team: 0, attempt: 1 },
    '218:verify': { key: '218:verify', issue: 218, kind: 'verify', status: 'handed-back', team: 2, roundTeams: [1, 2], avoid: [0, 1], attempt: 2, taskId: 'velita-218-gold-a2' },
  };
  const { intake, github, tick } = rig({ issues: [{ number: 218, title: 'Sky', body: 'Done when ...' }], settings: { verify: true, maxTeams: 2 }, teams: 4, store: memoryStateStore({ tasks, archive: [], events: [] }) });
  // still labelled: nothing is queued, and since every piece ended in a final state the label comes off
  assert.deepEqual((await tick()).queue, []);
  assert.deepEqual(github.issues.get(218).labels, []);
  assert.ok(intake.records['218:verify'].unlabelledAt);
  assert.equal(intake.records['218:verify'].status, 'handed-back');
  // a person puts the label back: "take it again"
  github.issues.get(218).labels = ['final-review', 'swarm'];
  assert.deepEqual((await tick()).queue, []);
  const record = intake.records['218:verify'];
  assert.equal(record.status, 'assigned', 'assigned in the same round');
  assert.equal(record.attempt, 3);
  assert.deepEqual(record.roundTeams, [], 'a new round: maxTeams counts again');
  assert.ok(![0, 1, 2].includes(record.team), 'prefers a team that neither built nor checked it');
});

test('a handed-back build piece labelled again is built again; merged work with the gold check is not', () => {
  assert.equal(buildTakenAgain({ status: 'handed-back', unlabelledAt: 'x' }, { verify: true }), true);
  assert.equal(buildTakenAgain({ status: 'handed-back' }, { verify: true }), false);
  assert.equal(buildTakenAgain({ status: 'merged', unlabelledAt: 'x' }, { verify: true }), false);
  assert.equal(buildTakenAgain({ status: 'merged', unlabelledAt: 'x' }, { verify: false }), true);
  assert.equal(buildTakenAgain({ status: 'dropped' }, { verify: true }), true);
});

/* ---------------- a whole issue ---------------- */
test('an issue goes from its label to a merged PR, then a gold check by another team closes it as gold', async () => {
  const { intake, board, github, workspace, tick } = rig({ issues: [{ number: 5, title: 'First minute', body: 'Done when ...', url: 'https://github.test/issues/5' }], settings: { verify: true } });
  await tick();
  const build = intake.records['5'];
  assert.equal(build.status, 'assigned');
  assert.equal(build.taskId, 'velita-5');
  const assigned = board.tasks.get('velita-5');
  assert.equal(assigned.assignee, `m${build.team}-a0`);
  assert.match(assigned.problem, /^Velita issue #5: First minute/);
  assert.match(assigned.problem, /git checkout -B swarm\/velita-5 origin\/main/);
  assert.match(assigned.problem, /hand-in files: hand them in, never commit them/);

  board.accept('velita-5', { 'SWARM.patch': patchOf('src/a.mjs', 'test/a.test.mjs', 'SWARM_VERIFY.md'), 'SWARM_VERIFY.md': '- point: met in src/a.mjs' });
  await tick();
  assert.equal(intake.records['5'].status, 'ci');
  assert.deepEqual(workspace.staged[0].changed, ['src/a.mjs', 'test/a.test.mjs'], 'hand-in files never reach the PR');
  const pr = github.prs.get(intake.records['5'].pr);
  assert.equal(pr.branch, 'swarm/velita-5');
  assert.match(pr.body, /Every point of the issue/);
  assert.equal(pr.draft, false);

  await tick();
  assert.equal(intake.records['5'].status, 'merged');
  assert.equal(pr.state, 'MERGED');
  assert.ok(github.comments.some(([n, body]) => n === 5 && /gold check/.test(body)));

  await tick();
  const gold = intake.records['5:verify'];
  assert.equal(gold.kind, 'verify');
  assert.notEqual(gold.team, build.team, 'a team that did not build it');
  assert.match(board.tasks.get('velita-5-gold').problem, /^Gold check of Velita issue #5/);
  board.accept('velita-5-gold', { 'SWARM_VERIFY.md': '- point: met, checked by running the test' });
  await tick();
  assert.equal(intake.records['5:verify'].status, 'verified');
  assert.equal(github.issues.get(5).state, 'CLOSED');
  assert.deepEqual(github.issues.get(5).labels, ['swarm-gold']);
  assert.equal(github.prs.size, 1, 'the gold check opened no PR');
});

test('a change to held paths runs CI, then waits unmerged; when a person merges it the gold check follows', async () => {
  const { intake, board, github, tick, advance } = rig({ issues: [{ number: 7, title: 'Deploy', body: 'x' }], settings: { verify: true, heldPaths: ['^\\.github/'] } });
  await tick();
  board.accept('velita-7', { 'SWARM.patch': patchOf('.github/workflows/ci.yml', 'test/ci.test.mjs') });
  await tick();
  const pr = github.prs.get(intake.records['7'].pr);
  assert.equal(pr.draft, true);
  assert.deepEqual(pr.labels, ['swarm', 'final-review']);
  await tick();
  assert.equal(intake.records['7'].status, 'held');
  assert.equal(pr.state, 'OPEN');
  assert.ok(github.issues.get(7).labels.includes('final-review'));
  await tick();
  assert.equal(github.issues.get(7).labels.includes('swarm'), false, 'held is final: the label comes off');
  pr.state = 'MERGED';
  github.issues.get(7).labels.push('swarm');
  advance(11 * 60000);
  await tick();
  assert.equal(intake.records['7'].status, 'merged');
  await tick();
  assert.equal(intake.records['7:verify']?.status, 'assigned');
});

test('a piece its reviewer rejected twice goes to a fresh team, and after maxTeams waits for the final review', async () => {
  const { intake, board, github, tick } = rig({ issues: [{ number: 9, title: 'Reef', body: 'x' }], settings: { maxTeams: 2 }, teams: 3 });
  await tick();
  const first = intake.records['9'];
  board.rejectionsOf.set('velita-9', 2);
  board.tasks.get('velita-9').status = 'revision_required';
  await tick();
  assert.equal(intake.records['9'].status, 'requeued');
  await tick();
  const second = intake.records['9'];
  assert.equal(second.status, 'assigned');
  assert.equal(second.taskId, 'velita-9.a2');
  assert.notEqual(second.team, first.team);
  assert.ok(board.paused.includes('velita-9'));
  board.rejectionsOf.set('velita-9.a2', 2);
  board.tasks.get('velita-9.a2').status = 'revision_required';
  await tick();
  await tick();
  assert.equal(intake.records['9'].status, 'handed-back');
  assert.ok(github.issues.get(9).labels.includes('final-review'));
  assert.ok(github.comments.some(([, body]) => /2 team\(s\) could not finish it/.test(body)));
});

test('failed merge checks send the piece back as .r2, then to a fresh team', async () => {
  const { intake, board, github, tick } = rig({ issues: [{ number: 11, title: 'Glide', body: 'x' }], settings: { maxTeams: 2 } });
  await tick();
  board.accept('velita-11', { 'SWARM.patch': patchOf('src/g.mjs', 'test/g.test.mjs') });
  await tick();
  github.checksResult = { ok: false, reason: 'GitHub CI failed: run 1' };
  await tick();
  const record = intake.records['11'];
  assert.equal(record.taskId, 'velita-11.r2');
  assert.equal(record.pr, null);
  assert.deepEqual(record.previousPrs, [100]);
  assert.equal(github.prs.get(100).state, 'CLOSED');
  board.accept('velita-11.r2', { 'SWARM.patch': patchOf('src/g.mjs', 'test/g.test.mjs') });
  await tick();
  assert.equal(github.prs.get(intake.records['11'].pr).branch, 'swarm/velita-11.r2');
  await tick();
  assert.equal(intake.records['11'].status, 'requeued');
});

test('a change without tests or one too large is not opened as a PR', async () => {
  const { intake, board, github, tick } = rig({ issues: [{ number: 12, title: 'x', body: 'x' }] });
  await tick();
  board.accept('velita-12', { 'SWARM.patch': patchOf('src/only.mjs') });
  await tick();
  assert.equal(github.prs.size, 0);
  assert.equal(intake.records['12'].taskId, 'velita-12.r2');
  assert.match(intake.records['12'].lastFailure, /no tests/);
});

test('an issue that loses its label while it is built is dropped and paused on the board; the label back takes it again', async () => {
  const { intake, board, github, tick } = rig({ issues: [{ number: 13, title: 'x', body: 'x' }] });
  await tick();
  github.issues.get(13).labels = [];
  await tick();
  assert.equal(intake.records['13'].status, 'dropped');
  assert.ok(board.paused.includes('velita-13'));
  github.issues.get(13).labels = ['swarm'];
  await tick();
  assert.equal(intake.records['13'].taskId, 'velita-13.a2');
});

test('a duplicate PR is closed and the piece it covers is not built again', async () => {
  const { intake, github, tick } = rig({ issues: [{ number: 14, title: 'x', body: 'x' }] });
  github.prs.set(50, { number: 50, branch: 'swarm/velita-14', state: 'OPEN' });
  github.prs.set(60, { number: 60, branch: 'swarm/velita-14-a2', state: 'OPEN' });
  await tick();
  assert.equal(github.prs.get(60).state, 'CLOSED');
  assert.match(github.calls.find(c => c[0] === 'closePr')[2], /Duplicate of #50/);
  assert.equal(intake.records['14'], undefined, 'PR #50 builds it already');
});

test('a big issue goes to its lead with FACTORY\'s limits and part settings', async () => {
  const { board, tick } = rig({ issues: [{ number: 15, title: 'Big', body: 'x'.repeat(5000) }],
    settings: { direct: true, bigIssueChars: 3000, parts: true, maxTaskMinutes: 240, maxIdleTurns: 30, partDefaults: { partMinutes: 60 } } });
  await tick();
  const task = board.tasks.get('velita-15');
  assert.match(task.assignee, /-a0$/);
  assert.equal(task.maxTaskMinutes, 240);
  assert.equal(task.maxIdleTurns, 30);
  assert.equal(task.releaseTo, 'supervisor');
  assert.deepEqual(task.partDefaults, { maxIdleTurns: 30, partMinutes: 60, maxAttempts: 3, maxRejections: 2 });
  assert.match(task.problem, /factory_plan_parts \{parentTask: "velita-15"/);
});

test('a small issue goes straight to a builder when direct is on', async () => {
  const { board, tick } = rig({ issues: [{ number: 16, title: 'Small', body: 'x' }], settings: { direct: true } });
  await tick();
  assert.match(board.tasks.get('velita-16').assignee, /^m\d-a1$/);
});

test('a board that took a piece back (its limit) hands it to a fresh team', async () => {
  const { intake, board, tick } = rig({ issues: [{ number: 17, title: 'x', body: 'x' }], settings: { maxTeams: 2, maxTaskMinutes: 60 } });
  await tick();
  Object.assign(board.tasks.get('velita-17'), { status: 'paused', paused: true });
  const obs = board.observation();
  obs.workflows[0].releases = [{ to: 'supervisor', reason: 'no hand-in within 60 minutes' }];
  await intake.tick({ observation: obs });
  assert.equal(intake.records['17'].status, 'requeued');
  assert.match(intake.records['17'].note, /60 minutes/);
});

test('without an observation (machines stopped) nothing is assigned, but the queue and labels still work', async () => {
  const { intake, board } = rig({ issues: [{ number: 18, title: 'x', body: 'x' }] });
  const { queue } = await intake.tick();
  assert.deepEqual(queue.map(p => p.key), ['18']);
  assert.equal(board.tasks.size, 0);
});

test('a fleet with a shard takes only its own issues and leaves the rest alone', async () => {
  const { intake } = rig({ issues: [{ number: 20, title: 'even', body: 'x' }, { number: 21, title: 'odd', body: 'x' }], settings: { shard: fleetB.shard } });
  assert.deepEqual((await intake.tick()).queue.map(p => p.key), ['21']);
});

test('claims files: a fleet publishes what it holds, reads its peers, and ignores a stopped one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-intake-claims-'));
  try {
    let t = Date.parse('2026-12-13T10:00:00Z');
    const a = fileClaims({ file: join(dir, 'a.json'), peerFiles: [join(dir, 'b.json')], now: () => t });
    const b = fileClaims({ file: join(dir, 'b.json'), peerFiles: [join(dir, 'a.json'), join(dir, 'missing.json')], now: () => t });
    a.publish({ 5: 'working', '5:verify': 'merged' });
    assert.deepEqual([...b.read()], [['5', 'working'], ['5:verify', 'merged']]);
    t += 16 * 60000;
    assert.equal(b.read().size, 0, 'a claims file older than 15 minutes belongs to a stopped fleet');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('records survive a restart: a new intake on the same state file goes on where the last one stopped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-intake-state-'));
  try {
    const file = join(dir, 'state.json');
    const one = rig({ issues: [{ number: 22, title: 'x', body: 'x' }], store: fileStateStore(file) });
    await one.tick();
    const two = createIssueIntake({ github: one.github, board: one.board, workspace: one.workspace, label: 'swarm', taskPrefix: 'velita-', branchPrefix: 'swarm/', store: fileStateStore(file) });
    await two.tick({ observation: one.board.observation() });
    assert.equal(two.records['22'].taskId, 'velita-22');
    assert.equal(one.board.tasks.size, 1, 'not assigned twice');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks['22'].status, 'assigned');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the closing rule: a gold check closes its issue only when nothing else is open', () => {
  const gold = { key: '41:verify', kind: 'verify', status: 'verified' };
  assert.equal(closesIssue(gold, [gold, { key: '41:a', status: 'merged' }]), true);
  assert.equal(closesIssue(gold, [gold, { key: '41:a', status: 'held' }]), false);
  assert.equal(closesIssue({ key: '41:a', status: 'verified' }, [{ key: '41:a' }, { key: '41:b', status: 'verified' }]), true);
  assert.equal(closesIssue({ key: '41:a', status: 'verified' }, [{ key: '41:a' }, { key: '41:b', status: 'merged' }]), false);
});

/* ---------------- adapters ---------------- */
test('githubCli and fleetBoard speak gh and the board\'s operator route', async () => {
  const seen = [];
  const gh = githubCli({ repo: 'flujo-app/velita', run: async (args, options) => { seen.push([args, options?.input]); return args[0] === 'pr' && args[1] === 'create' ? 'https://github.com/flujo-app/velita/pull/77\n' : '[]'; } });
  assert.deepEqual(await gh.createPr({ branch: 'swarm/velita-5', base: 'main', title: 'T', body: 'B', labels: ['swarm'], draft: true }), { number: 77, url: 'https://github.com/flujo-app/velita/pull/77' });
  assert.deepEqual(seen[0], [['pr', 'create', '-R', 'flujo-app/velita', '--head', 'swarm/velita-5', '--base', 'main', '--title', 'T', '--body-file', '-', '--label', 'swarm', '--draft'], 'B']);
  assert.throws(() => githubCli({ repo: 'not a repo' }), /owner\/name/);
  const calls = [];
  const board = fleetBoard({ request: async (path, body) => { calls.push([path, body]); return body.arguments.path ? { base64: Buffer.from('hi').toString('base64'), done: true } : { files: [{ path: 'SWARM.patch' }], next: null }; }, command: async (agent, c) => calls.push([agent, c]) });
  assert.deepEqual(await board.candidateFiles('c1'), [{ path: 'SWARM.patch' }]);
  assert.equal(await board.readFile('c1', 'SWARM.patch'), 'hi');
  await board.message('m0-a0', { id: 'x', text: 'hello' });
  assert.deepEqual(calls.at(-1), ['m0-a0', { id: 'x', action: 'message', message: 'hello' }]);
  assert.equal(calls[0][0], '/operator/workflow');
});

test('gitWorkspace: a real clone; hand-in files never reach the commit, a hand-in-only patch changes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-intake-git-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const remote = join(dir, 'remote.git'), seed = join(dir, 'seed'), clone = join(dir, 'clone');
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    git(dir, 'init', '-q', '-b', 'main', seed);
    for (const [k, v] of [['user.name', 'test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(seed, 'config', k, v);
    writeFileSync(join(seed, 'a.txt'), 'one\n');
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'seed'); git(seed, 'remote', 'add', 'origin', remote); git(seed, 'push', '-q', 'origin', 'main');
    git(dir, 'clone', '-q', remote, clone);
    for (const [k, v] of [['user.name', 'test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false']]) git(clone, 'config', k, v);
    // a team's change, as it hands it in: code, a test, and its hand-in notes committed by mistake
    writeFileSync(join(seed, 'a.txt'), 'two\n');
    writeFileSync(join(seed, 'a.test.mjs'), 'test\n');
    writeFileSync(join(seed, 'SWARM_VERIFY.md'), 'evidence\n');
    writeFileSync(join(seed, 'SWARM_NOTE.md'), 'note\n');
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'work');
    const patch = git(seed, 'diff', '--binary', 'HEAD~1', 'HEAD');
    const ws = gitWorkspace({ clone, workRoot: join(dir, 'work') });
    const staged = await ws.stage({ branch: 'swarm/velita-5', patch, isHandIn: handInMatcher() });
    assert.equal(staged.status, 'ok');
    assert.deepEqual(staged.changed.sort(), ['a.test.mjs', 'a.txt']);
    assert.equal(staged.lines, 3);
    const sha = await staged.commit('Title (#5)', 'Body');
    await staged.discard();
    assert.deepEqual(git(remote, 'ls-tree', '--name-only', sha).trim().split('\n').sort(), ['a.test.mjs', 'a.txt']);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/swarm/velita-5').trim(), sha);

    const onlyNotes = git(seed, 'diff', '--binary', 'HEAD~1', 'HEAD', '--', 'SWARM_VERIFY.md', 'SWARM_NOTE.md');
    const empty = await ws.stage({ branch: 'swarm/velita-6', patch: onlyNotes, isHandIn: handInMatcher() });
    assert.deepEqual(empty.changed, []);
    await empty.discard();

    git(seed, 'reset', '-q', '--hard', 'HEAD~1');
    writeFileSync(join(seed, 'a.txt'), 'three\n'); git(seed, 'commit', '-q', '-am', 'other'); git(seed, 'push', '-q', 'origin', 'main');
    const conflict = await ws.stage({ branch: 'swarm/velita-7', patch, isHandIn: handInMatcher() });
    assert.equal(conflict.status, 'conflict');
    assert.equal(git(clone, 'worktree', 'list').trim().split('\n').length, 1, 'every worktree removed again');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- task actions from the fleet's controls (FACTORY#160) ---------------- */
test('cancel-task: the piece stops, waits for a person, and its label coming back hands it over again', async () => {
  const { intake, board, github, tick } = rig({ issues: [{ number: 21, title: 'Lantern', body: 'x' }] });
  await tick();
  assert.equal(intake.records['21'].status, 'assigned');
  const text = await intake.cancelTask('velita-21', { by: 'mario' });
  assert.match(text, /velita-21 \(#21\) is cancelled by mario/);
  assert.deepEqual([intake.records['21'].status, intake.records['21'].cancelledBy], ['handed-back', 'mario']);
  assert.ok(github.comments.some(([n, body]) => n === 21 && /cancelled by mario/.test(body)));
  await tick();
  assert.ok(board.paused.includes('velita-21'), 'its board task is paused once the board is up');
  assert.equal(intake.records['21'].status, 'handed-back', 'not handed out again');
  assert.equal(github.issues.get(21).labels.includes('swarm'), false, 'the label comes off');
  await assert.rejects(intake.cancelTask('velita-21'), /already ended/);
  await assert.rejects(intake.cancelTask('velita-999'), /not a piece this intake handed out/);
  // Sent round again with a fresh team: the label comes back and another team takes it as a new try.
  const first = intake.records['21'].team;
  assert.match(await intake.retryTask('velita-21', { freshTeam: true, by: 'mario' }), /goes round again by mario with a fresh team/);
  assert.ok(github.issues.get(21).labels.includes('swarm'));
  await tick();
  const again = intake.records['21'];
  assert.deepEqual([again.status, again.taskId], ['assigned', 'velita-21.a2']);
  assert.notEqual(again.team, first);
});

test('retry-task closes an open PR of the piece and starts a new try; finished pieces are not retried', async () => {
  const { intake, board, github, tick } = rig({ issues: [{ number: 22, title: 'Tide', body: 'x' }, { number: 23, title: 'Moon', body: 'x' }] });
  await tick();
  github.checksResult = { wait: true };
  board.accept('velita-22', { 'SWARM.patch': patchOf('src/t.mjs', 'test/t.test.mjs') });
  await tick();
  const pr = intake.records['22'].pr;
  assert.equal(intake.records['22'].status, 'ci');
  await intake.retryTask('velita-22', { by: 'mario' });
  assert.equal(github.prs.get(pr).state, 'CLOSED');
  assert.deepEqual([intake.records['22'].status, intake.records['22'].pr, intake.records['22'].previousPrs], ['requeued', null, [pr]]);
  await tick();
  assert.equal(intake.records['22'].taskId, 'velita-22.a2');
  assert.ok(board.paused.includes('velita-22'), 'the old board task is paused');
  // A busy intake (in its round) refuses for now; the operator tries again next round.
  intake.busy = true;
  await assert.rejects(intake.retryTask('velita-23'), error => error.busy === true);
  intake.busy = false;
  github.checksResult = { ok: true };
  board.accept('velita-23', { 'SWARM.patch': patchOf('src/m.mjs', 'test/m.test.mjs') });
  await tick(); await tick();
  assert.equal(intake.records['23'].status, 'merged');
  await assert.rejects(intake.retryTask('velita-23'), /is finished \(merged\)/);
});

test('githubCli.checks waits when ciWorkflows are expected or the PR is inside the CI grace window', async () => {
  let runs = [];
  const run = async () => JSON.stringify({ workflow_runs: runs });
  const ghWithWorkflows = githubCli({ repo: 'example/app', ciWorkflows: ['CI'], run });
  const ghPlain = githubCli({ repo: 'example/app', run });
  const openedAt = '2026-12-15T10:00:00.000Z';
  const tEarly = Date.parse(openedAt) + 5_000;
  const tLate = Date.parse(openedAt) + 60_000;

  // Empty workflow_runs right after PR open must WAIT instead of reporting ok: true!
  assert.deepEqual(await ghPlain.checks('abc123', { openedAt, now: tEarly, minWaitMs: 30_000 }), { ok: false, wait: true });
  // Even after the grace window, if ciWorkflows is configured and none have appeared, keep waiting.
  assert.deepEqual(await ghWithWorkflows.checks('abc123', { openedAt, now: tLate, minWaitMs: 30_000 }), { ok: false, wait: true });
  // Without ciWorkflows, no run at all after the grace window is still no green (FACTORY#168): it waits, with a reason
  // a person is told once the checks stay silent.
  const none = await ghPlain.checks('abc123', { openedAt, now: tLate, minWaitMs: 30_000 });
  assert.deepEqual([none.ok, none.wait], [false, true]);
  assert.match(none.reason, /no GitHub CI run started.*ciWorkflows: \[\]/);
  assert.deepEqual([(await ghPlain.checks('abc123')).ok, (await ghPlain.checks('abc123')).wait], [false, true], 'without openedAt too');
  // A repository without GitHub Actions says so with ciWorkflows: [] (its app's own ci adapter checks it).
  assert.deepEqual(await githubCli({ repo: 'example/app', ciWorkflows: [], run: async () => { throw new Error('not asked'); } }).checks('abc123'), { ok: true });
  // When the expected CI workflow appears and succeeds -> ok: true.
  runs = [{ name: 'CI', status: 'completed', conclusion: 'success', html_url: 'https://github.test/run/1' }];
  assert.deepEqual(await ghWithWorkflows.checks('abc123', { openedAt, now: tEarly, minWaitMs: 30_000 }), { ok: true });
});

test('githubCli.checks: every finished run that did not succeed blocks the merge, with or without jobs and steps (FACTORY#168)', async () => {
  let runs = [], jobs = [];
  const gh = githubCli({ repo: 'o/r', run: async args => JSON.stringify(String(args[1]).includes('/jobs') ? { total_count: jobs.length, jobs } : { total_count: runs.length, workflow_runs: runs }) });
  const run = (conclusion, extra = {}) => ({ id: 1, workflow_id: 7, run_number: 1, event: 'pull_request', name: 'CI', status: 'completed', conclusion, html_url: 'https://github.test/run/1', ...extra });
  // A spending limit: the run fails and its jobs end failed without a single step.
  runs = [run('failure')]; jobs = [{ conclusion: 'failure', steps: [] }];
  assert.deepEqual(await gh.checks('abc'), { ok: false, reason: 'GitHub CI did not pass (failure): https://github.test/run/1' });
  jobs = [];
  assert.equal((await gh.checks('abc')).ok, false, 'a failed run with no jobs at all');
  // A workflow file that is broken or not allowed: startup_failure, no jobs.
  runs = [run('startup_failure')];
  assert.deepEqual(await gh.checks('abc'), { ok: false, reason: 'GitHub CI did not pass (startup_failure): https://github.test/run/1' });
  for (const conclusion of ['action_required', 'cancelled', 'timed_out', 'stale', null]) {
    runs = [run(conclusion)];
    const answer = await gh.checks('abc');
    assert.deepEqual([answer.ok, answer.wait], [false, undefined], String(conclusion));
  }
  runs = [run(null, { status: 'action_required' })];
  assert.deepEqual([(await gh.checks('abc')).ok, (await gh.checks('abc')).wait], [false, undefined], 'a run waiting for approval');
  // One red workflow among green ones blocks; skipped and neutral runs do not.
  runs = [run('success'), run('skipped', { workflow_id: 8, id: 2 }), run('neutral', { workflow_id: 9, id: 3 })];
  assert.deepEqual(await gh.checks('abc'), { ok: true });
  runs.push(run('failure', { workflow_id: 10, id: 4, html_url: 'red' }));
  assert.equal((await gh.checks('abc')).reason, 'GitHub CI did not pass (failure): red');
  // A run still going means wait.
  runs = [run('success'), run(null, { workflow_id: 8, id: 2, status: 'in_progress' })];
  assert.deepEqual(await gh.checks('abc'), { ok: false, wait: true });
  // Of several runs of one workflow and event on the commit, the newest counts: a cancelled run a newer one replaced
  // does not block, and a red newest run is not hidden by an older green one.
  runs = [run('cancelled'), run('success', { id: 2, run_number: 2 })];
  assert.deepEqual(await gh.checks('abc'), { ok: true });
  runs = [run('success'), run('failure', { id: 2, run_number: 2, html_url: 'newest' })];
  assert.equal((await gh.checks('abc')).reason, 'GitHub CI did not pass (failure): newest');
  runs = [run('success'), run('failure', { id: 2, event: 'push', html_url: 'push' })];
  assert.equal((await gh.checks('abc')).reason, 'GitHub CI did not pass (failure): push', 'another event is another run');
});

test('a PR whose GitHub CI never really ran is not merged, even with adminMerge (FACTORY#168)', async () => {
  for (const [conclusion, jobs] of [['failure', [{ conclusion: 'failure', steps: [] }]], ['startup_failure', []]]) {
    const runs = [{ id: 1, workflow_id: 7, run_number: 1, event: 'pull_request', name: 'CI', status: 'completed', conclusion, html_url: 'https://github.test/run/1' }];
    const merges = [];
    const real = githubCli({ repo: 'o/r', adminMerge: true, run: async args => {
      if (args[0] === 'pr' && args[1] === 'merge') { merges.push(args); return ''; }
      return JSON.stringify(String(args[1]).includes('/jobs') ? { total_count: jobs.length, jobs } : { total_count: runs.length, workflow_runs: runs });
    } });
    const { intake, board, github, tick } = rig({ issues: [{ number: 30, title: 'T30', body: 'x' }] });
    github.checks = real.checks;
    await tick();
    board.accept('velita-30', { 'SWARM.patch': patchOf('src/a.mjs', 'test/a.test.mjs') });
    await tick(); await tick(); await tick();
    assert.deepEqual(merges, [], conclusion);
    assert.notEqual(intake.records['30'].status, 'merged', conclusion);
    assert.equal(github.prs.get(100).state, 'CLOSED', `${conclusion}: the PR closes and the piece goes back`);
    assert.equal(intake.records['30'].taskId, 'velita-30.r2');
  }
});

test('workflow files are held for a person by default, and the default can be replaced (FACTORY#168)', async () => {
  assert.deepEqual([...DEFAULT_HELD_PATHS], ['^\\.github/workflows/']);
  const { intake, board, github, tick } = rig({ issues: [{ number: 31, title: 'T31', body: 'x' }] });
  await tick();
  board.accept('velita-31', { 'SWARM.patch': patchOf('.github/workflows/ci.yml', 'test/a.test.mjs') });
  await tick(); await tick();
  assert.equal(intake.records['31'].status, 'held');
  assert.deepEqual(intake.records['31'].hold, ['.github/workflows/ci.yml']);
  assert.equal(github.prs.get(100).state, 'OPEN');
  assert.equal(github.prs.get(100).draft, true);
  const other = rig({ issues: [{ number: 32, title: 'T32', body: 'x' }], settings: { heldPaths: [] } });
  await other.tick();
  other.board.accept('velita-32', { 'SWARM.patch': patchOf('.github/workflows/ci.yml', 'test/a.test.mjs') });
  await other.tick(); await other.tick();
  assert.equal(other.intake.records['32'].status, 'merged', 'an app that sets heldPaths: [] chose that');
});

/* ---------------- when GitHub, the board or this process fails half way ---------------- */
const CHANGE = { 'SWARM.patch': patchOf('src/a.mjs', 'test/a.test.mjs') };
const issue = (number, body = 'x') => ({ number, title: `T${number}`, body });
/** Lets the next call of one fake fail. */
function failOnce(target, name, message = 'HTTP 502', { after = false } = {}) {
  const real = target[name];
  target[name] = async (...args) => { target[name] = real; if (after) await real(...args); throw new Error(message); };
}

test('a PR from a fork never counts as a piece\'s PR, whatever its branch is called', async () => {
  const { intake, github, tick } = rig({ issues: [issue(5), issue(6)] });
  const listed = [{ number: 90, headRefName: 'swarm/velita-5', isCrossRepository: true, url: 'u90' }];
  const gh = githubCli({ repo: 'o/r', run: async args => {
    // gh gives only the fields it is asked for
    const fields = args.at(-1).split(',');
    return JSON.stringify(listed.map(pr => Object.fromEntries(Object.entries(pr).filter(([name]) => fields.includes(name)))));
  } });
  github.listOpenPrs = gh.listOpenPrs;
  await tick();
  assert.equal(intake.records['5'].status, 'assigned', 'the stranger\'s PR does not take the issue off the queue');
  listed.push({ number: 91, headRefName: 'swarm/velita-6', isCrossRepository: true, url: 'u91' });
  await tick();
  assert.equal(intake.records['6'].status, 'assigned', 'nor does it stop a piece that is being built');
  // A person's own PR from a branch of the repository still does.
  listed.push({ number: 92, headRefName: 'swarm/velita-6', isCrossRepository: false, url: 'u92' });
  await tick();
  assert.equal(intake.records['6'].status, 'dropped');
});

test('githubCli.checks reads every page of runs; a page it cannot read means wait, never green', async () => {
  const page = (url, all, field) => { const size = Number(url.searchParams.get('per_page') ?? 30), n = Number(url.searchParams.get('page') ?? 1); return { total_count: all.length, [field]: all.slice((n - 1) * size, n * size) }; };
  // 130 workflows on one commit, each with its own run.
  const runsOf = red => Array.from({ length: 130 }, (_, i) => ({ id: i + 1, workflow_id: i + 1, name: 'CI', status: 'completed', conclusion: i === red ? 'failure' : 'success', html_url: `run ${i + 1}` }));
  const github = (runs, { broken = () => false } = {}) => githubCli({ repo: 'o/r', run: async args => {
    const url = new URL(`https://api.test/${args[1]}`);
    if (broken(url)) throw new Error('HTTP 502');
    return JSON.stringify(page(url, runs, 'workflow_runs'));
  } });
  assert.deepEqual(await github(runsOf(0)).checks('abc'), { ok: false, reason: 'GitHub CI did not pass (failure): run 1' });
  assert.equal((await github(runsOf(120)).checks('abc')).ok, false, 'run 121 failed');
  assert.deepEqual(await github(runsOf(-1)).checks('abc'), { ok: true });
  const answer = await github(runsOf(-1), { broken: url => url.searchParams.get('page') === '2' }).checks('abc');
  assert.deepEqual([answer.ok, answer.wait], [false, true]);
  // Fewer entries than GitHub says there are: not all of them were read.
  const short = await githubCli({ repo: 'o/r', run: async () => JSON.stringify({ total_count: 3, workflow_runs: [] }) }).checks('abc');
  assert.deepEqual([short.ok, short.wait], [false, true]);
});

test('gitWorkspace names every changed file as it is: renames under both names, names git would quote, files that are not UTF-8', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-intake-names-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const config = cwd => { for (const [k, v] of [['user.name', 'test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(cwd, 'config', k, v); };
  try {
    const remote = join(dir, 'remote.git'), seed = join(dir, 'seed'), clone = join(dir, 'clone');
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote); git(dir, 'init', '-q', '-b', 'main', seed); config(seed);
    mkdirSync(join(seed, 'payments'));
    writeFileSync(join(seed, 'payments', 'charge.mjs'), 'one\ntwo\nthree\nfour\nfive\n');
    writeFileSync(join(seed, 'old.txt'), Buffer.from('Gr\u00fc\u00dfe\n', 'latin1'));
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'seed'); git(seed, 'remote', 'add', 'origin', remote); git(seed, 'push', '-q', 'origin', 'main');
    git(dir, 'clone', '-q', remote, clone); config(clone);
    mkdirSync(join(seed, 'lib'));
    git(seed, 'mv', 'payments/charge.mjs', 'lib/charge.mjs');
    writeFileSync(join(seed, 'pr\u00fcfung.yml'), 'on: push\n');
    writeFileSync(join(seed, 'old.txt'), Buffer.from('Gr\u00fc\u00dfe, sch\u00f6n\n', 'latin1'));
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'work');
    const patch = git(seed, 'diff', '-M', 'HEAD~1', 'HEAD');
    // The way the intake gets it: in base64 pieces from the board.
    const board = fleetBoard({ request: async () => ({ base64: patch.toString('base64'), done: true }) });
    const patchBytes = await board.readBytes?.('c', 'SWARM.patch');
    const staged = await gitWorkspace({ clone, workRoot: join(dir, 'work') })
      .stage({ branch: 'swarm/velita-5', patch: await board.readFile('c', 'SWARM.patch'), patchBytes, isHandIn: handInMatcher() });
    assert.equal(staged.status, 'ok', staged.detail);
    const sha = await staged.commit('T', 'B');
    await staged.discard();
    assert.deepEqual(staged.changed.sort(), ['lib/charge.mjs', 'old.txt', 'payments/charge.mjs', 'pr\u00fcfung.yml']);
    assert.deepEqual(git(remote, 'show', `${sha}:old.txt`), Buffer.from('Gr\u00fc\u00dfe, sch\u00f6n\n', 'latin1'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('records that cannot be read fail one round, not every later one', async () => {
  const store = memoryStateStore(), read = store.read;
  store.read = () => { store.read = read; throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); };
  const { intake, tick } = rig({ issues: [issue(5)], store });
  await assert.rejects(tick(), /EBUSY/);
  assert.equal((await tick()).skipped, undefined);
  assert.equal(intake.records['5'].status, 'assigned');
});

test('a PR that was opened although the answer was lost is this piece\'s own: it goes on, and a held one stays held', async () => {
  const { intake, board, github, tick } = rig({ issues: [issue(5), issue(6)], settings: { heldPaths: ['^deploy/'] } });
  await tick();
  board.accept('velita-5', CHANGE);
  failOnce(github, 'createPr', 'timeout', { after: true });
  await tick();
  assert.equal(intake.records['5'].pr ?? null, null);
  await tick();
  assert.deepEqual([intake.records['5'].status, intake.records['5'].pr, github.prs.get(100).state], ['merged', 100, 'MERGED']);
  board.accept('velita-6', { 'SWARM.patch': patchOf('deploy/a.yml', 'test/a.test.mjs') });
  failOnce(github, 'createPr', 'timeout', { after: true });
  await tick(); await tick();
  assert.deepEqual([intake.records['6'].status, intake.records['6'].pr, github.prs.get(101).state], ['held', 101, 'OPEN']);
  assert.equal(github.prs.size, 2, 'no second PR');
  // A PR of another branch is not adopted: it covers the piece, as before.
  const other = rig({ issues: [issue(7)] });
  await other.tick();
  other.board.accept('velita-7', CHANGE);
  failOnce(other.github, 'createPr', 'timeout');
  await other.tick();
  other.github.prs.set(50, { number: 50, branch: 'swarm/velita-7-a2', state: 'OPEN' });
  await other.tick();
  assert.equal(other.intake.records['7'].status, 'dropped');
});

test('a piece goes back only once its PR is really closed; until then the record stays and nothing is said twice', async () => {
  const ci = { start: async () => ({ what: 'tests' }), poll: async () => ({ status: 'failed', summary: 'red' }) };
  const { intake, board, github, tick } = rig({ issues: [issue(5)], settings: { ci } });
  await tick(); board.accept('velita-5', CHANGE); await tick(); await tick();
  failOnce(github, 'closePr');
  await tick();
  assert.deepEqual([intake.records['5'].status, intake.records['5'].pr, github.prs.get(100).state], ['ci', 100, 'OPEN']);
  await tick();
  assert.deepEqual([intake.records['5'].taskId, github.prs.get(100).state], ['velita-5.r2', 'CLOSED']);
  assert.equal(github.comments.filter(([n, body]) => n === 100 && /CI failed/.test(body)).length, 1);
  await tick();
  assert.equal(intake.records['5'].status, 'assigned', 'the new try is not taken for a duplicate');
  // GitHub closed it and only the answer was lost: that is closed.
  board.accept('velita-5.r2', CHANGE); await tick(); await tick();
  failOnce(github, 'closePr', 'timeout', { after: true });
  await tick();
  assert.equal(intake.records['5'].status, 'handed-back');
});

test('cancel-task and retry-task do not report success while the PR is open, and it does not merge meanwhile', async () => {
  for (const [call, after] of [['cancelTask', 'handed-back'], ['retryTask', 'requeued']]) {
    const { intake, board, github, tick } = rig({ issues: [issue(5)] });
    await tick(); github.checksResult = { wait: true }; board.accept('velita-5', CHANGE); await tick();
    failOnce(github, 'closePr');
    await assert.rejects(intake[call]('velita-5', { by: 'mario' }), error => error.busy === true && /Could not close PR #100/.test(error.message));
    assert.equal(github.comments.filter(([n]) => n === 5).length, 0);
    github.checksResult = { ok: true };
    await tick();
    assert.deepEqual([intake.records['5'].status, github.prs.get(100).state], ['ci', 'OPEN'], 'not merged under the person\'s hands');
    await intake[call]('velita-5', { by: 'mario' });
    assert.deepEqual([intake.records['5'].status, github.prs.get(100).state], [after, 'CLOSED']);
  }
});

test('one piece the board refuses does not hold up the others; when its id is used up it goes out as a new try', async () => {
  const { intake, board, tick } = rig({ issues: [issue(1), issue(2), issue(3)] });
  const assign = board.assign, refuse = message => { throw Object.assign(new Error(message), { status: 400 }); };
  // The board has velita-1 from a call whose answer was lost, with another text.
  board.tasks.set('velita-1', { taskId: 'velita-1', status: 'ready' });
  board.assign = async args => args.taskId === 'velita-1' ? refuse('Fleet coordinator returned 400: Task identity has different immutable input.')
    : args.taskId === 'velita-2' ? refuse('Reviewer does not exist.') : assign(args);
  const { queue } = await tick();
  assert.deepEqual(queue.map(piece => piece.key), ['1', '2']);
  assert.equal(intake.records['3'].status, 'assigned');
  await tick();
  assert.deepEqual([intake.records['1'].taskId, intake.records['1'].status], ['velita-1.a2', 'assigned']);
  assert.ok(board.paused.includes('velita-1'), 'the task nobody follows is paused');
  assert.equal(intake.records['2'], undefined, 'refused for another reason: asked again, not counted as assigned');
  // No connection: nothing else is tried this round.
  const down = rig({ issues: [issue(1), issue(2)] }); let calls = 0;
  down.board.assign = async () => { calls++; throw new Error('fetch failed'); };
  await down.tick();
  assert.equal(calls, 1);
});

test('the commit names its issue without closing it: closing is the gold check\'s job', async () => {
  const { board, workspace, tick } = rig({ issues: [issue(5)] }), bodies = [], stage = workspace.stage;
  workspace.stage = async input => { const staged = await stage(input), commit = staged.commit; return { ...staged, commit: async (title, body) => { bodies.push(title + '\n\n' + body); return commit(); } }; };
  await tick(); board.accept('velita-5', CHANGE); await tick();
  assert.match(bodies[0], /Refs #5\./);
  assert.doesNotMatch(bodies[0], /\b(close[sd]?|fix(e[sd])?|resolve[sd]?):? +#\d/i);
});

test('an issue GitHub did not close after its gold check is closed in the next round, with the evidence once', async () => {
  const { intake, board, github, tick } = rig({ issues: [issue(5)], settings: { verify: true } });
  await tick(); board.accept('velita-5', CHANGE); await tick(); await tick(); await tick();
  board.accept('velita-5-gold', { 'SWARM_VERIFY.md': '- point: met' });
  failOnce(github, 'closeIssue');
  await tick();
  assert.equal(github.issues.get(5).state, 'OPEN');
  await tick(); await tick();
  assert.equal(github.issues.get(5).state, 'CLOSED');
  assert.ok(intake.records['5:verify'].closedAt);
  assert.equal(github.comments.filter(([n, body]) => n === 5 && /- point: met/.test(body ?? '')).length, 1);
});

test('checks that never finish: a PR a person merged or closed counts at once, and after ciTimeoutMinutes a person is told once', async () => {
  for (const [state, status] of [['MERGED', 'merged'], ['CLOSED', 'handed-back']]) {
    const { intake, board, github, tick, advance } = rig({ issues: [issue(5)], settings: { ciTimeoutMinutes: 90 } });
    await tick(); github.checksResult = { wait: true }; board.accept('velita-5', CHANGE); await tick(); await tick();
    const told = () => github.comments.filter(([n, body]) => n === 5 && /checks on #100 have not finished/.test(body)).length;
    assert.equal(told(), 0);
    advance(91 * 60000);
    await tick(); await tick();
    assert.equal(told(), 1);
    assert.equal(intake.records['5'].status, 'ci', 'it still merges by itself when they turn green');
    github.prs.get(100).state = state;
    await tick();
    assert.equal(intake.records['5'].status, status);
  }
});

test('when GitHub or the claims cannot be read, the round says that it does not know the queue, and why', async () => {
  const down = async () => { throw new Error('HTTP 403: rate limit'); };
  for (const [break_, problem] of [[rigged => { rigged.github.listIssues = down; }, /list the issues/], [rigged => { rigged.github.listOpenPrs = down; }, /open pull requests/], [rigged => { rigged.intake.claims = { publish() {}, read: down }; }, /claims/]]) {
    const rigged = rig({ issues: [issue(5)] });
    assert.deepEqual([(await rigged.intake.tick()).queueKnown, (await rigged.intake.tick()).problems], [true, []]);
    break_(rigged);
    const round = await rigged.intake.tick();
    assert.deepEqual([round.queueKnown, round.queue], [false, []]);
    assert.match(round.problems.join('\n'), problem);
  }
});

test('pieces the board no longer knows (a new run) are handed out again after five good readings in a row', async () => {
  const { intake, board, tick } = rig({ issues: [issue(1), issue(2), issue(3)], teams: 1, settings: { tasksPerTeam: 2 } });
  await tick();
  // Readings that fail or say nothing about tasks do not count, however many there are.
  for (let i = 0; i < 10; i++) { await intake.tick(); await intake.tick({ observation: { plan: { machines: 1, agentsPerMachine: 4 }, agents: [] } }); }
  const kept = new Map(board.tasks);
  board.tasks.clear();
  for (let i = 0; i < 4; i++) await tick();
  for (const [id, task] of kept) board.tasks.set(id, task);
  await tick(); // seen again: the count starts over
  board.tasks.clear();
  for (let i = 0; i < 4; i++) await tick();
  assert.deepEqual([intake.records['1'].taskId, intake.records['1'].status], ['velita-1', 'assigned']);
  // A dropped piece of the old run cannot be paused either, which stops nothing.
  board.pause = async () => { throw Object.assign(new Error('Workflow task not found.'), { status: 400 }); };
  intake.state.toPause = ['velita-90', 'velita-91'];
  intake.save();
  for (let i = 0; i < 3; i++) await tick();
  assert.deepEqual(intake.state.toPause, []);
  assert.deepEqual([intake.records['1'].taskId, intake.records['1'].status], ['velita-1.a2', 'assigned']);
  assert.equal(board.tasks.size, 2, 'both places of the team are in use again');
});

test('what is written on GitHub is on disk first: a process that ends in the same round does not write it again', async () => {
  const store = memoryStateStore(), { board, github, workspace, tick } = rig({ issues: [issue(5), issue(6)], store });
  await tick();
  board.rejectionsOf.set('velita-5', 2); board.tasks.get('velita-5').status = 'revision_required';
  let disk; const rejections = board.rejections;
  board.rejections = async id => { if (id === 'velita-6') disk ??= structuredClone(store.read()); return rejections(id); };
  await tick();
  const about5 = () => github.comments.filter(([n]) => n === 5).length;
  assert.equal(about5(), 1);
  const next = createIssueIntake({ github, board, workspace, label: 'swarm', taskPrefix: 'velita-', branchPrefix: 'swarm/', store: memoryStateStore(disk) });
  await next.tick({ observation: board.observation() });
  assert.equal(about5(), 1);
});

test('a peer\'s claims file that exists but cannot be read is an error, not an empty claim', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-intake-peer-'));
  try {
    writeFileSync(join(dir, 'b.json'), '{"at":"2026-12-');
    assert.throws(() => fileClaims({ peerFiles: [join(dir, 'b.json')] }).read(), /b\.json/);
    assert.equal(fileClaims({ peerFiles: [join(dir, 'missing.json')] }).read().size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('releaseTeam puts the open pieces of a stopped team back on the queue, without counting it as a failed try', async () => {
  const { intake, board, tick } = rig({ issues: [issue(1), issue(2)], settings: { maxTeams: 2 } });
  await tick();
  const mine = Object.values(intake.records).find(task => task.team === 1);
  assert.deepEqual(intake.releaseTeam(1, 'm1 is parked'), [mine.taskId]);
  assert.deepEqual([intake.records[mine.key].status, intake.records[mine.key].roundTeams], ['requeued', []]);
  intake.teamsOf = observation => teamsOf(observation).filter(team => team.id !== 1);
  await tick();
  assert.deepEqual([intake.records[mine.key].taskId, intake.records[mine.key].team], [`${mine.taskId}.a2`, 0]);
  assert.ok(board.paused.includes(mine.taskId));
});

test('an app CI run that takes too long is stopped before the next one starts (FACTORY#168)', async () => {
  const started = [], stopped = [];
  const ci = { start: async () => { started.push(started.length + 1); return { what: 'tests', run: started.length }; }, poll: async () => ({ status: 'running' }),
    cancel: async handle => { stopped.push(handle.run); } };
  const { intake, board, tick, advance } = rig({ issues: [{ number: 33, title: 'T33', body: 'x' }], settings: { ci, ciTimeoutMinutes: 5 } });
  await tick();
  board.accept('velita-33', { 'SWARM.patch': patchOf('src/a.mjs', 'test/a.test.mjs') });
  await tick(); await tick();
  assert.deepEqual(started, [1]);
  advance(6 * 60000);
  await tick();
  assert.deepEqual(stopped, [1], 'the old run is stopped');
  await tick();
  assert.deepEqual(started, [1, 2]);
  assert.equal(intake.records['33'].ci.handle.run, 2);
});

test('a board task that could not be paused when its piece was handed back is paused later (FACTORY#168)', async () => {
  const { intake, board, github, tick } = rig({ issues: [{ number: 34, title: 'T34', body: 'x' }] });
  await tick();
  github.checksResult = { ok: false, wait: true };
  board.accept('velita-34', { 'SWARM.patch': patchOf('src/a.mjs', 'test/a.test.mjs') });
  await tick();
  const pr = intake.records['34'].pr;
  github.prs.get(pr).state = 'CLOSED';
  failOnce(board, 'pause', 'connect ECONNREFUSED');
  await tick();
  assert.equal(intake.records['34'].status, 'handed-back');
  assert.ok(!board.paused.includes('velita-34'));
  assert.deepEqual(intake.state.toPause, ['velita-34']);
  await tick();
  assert.ok(board.paused.includes('velita-34'), 'paused in the next round');
  assert.deepEqual(intake.state.toPause, []);
});
