// Issue intake for fleets (flujo-app/FACTORY#136): labelled GitHub issues become pieces on a fleet's team board, an
// accepted hand-in becomes exactly one pull request, CI decides whether it merges or waits for a person, a team that
// did not build an issue gold-checks it before it closes, and a piece that failed goes to a fresh team.
//
// One intake runs per fleet, one round at a time (tick). It keeps its own records (a state store) and talks to the
// outside through adapters: github (githubCli), board (fleetBoard), workspace (gitWorkspace), ci (optional, the app's
// own CI steps) and claims (fileClaims, only when several fleets share a repository). The rules it follows are the
// pure functions in rules.mjs.
import { createHash } from 'node:crypto';
import {
  ACTIVE, ENDED, RELEASED, WAITING, DONE, ACCEPTED, verifyKey, issueOfKey, isVerifyKey, issuePieces, taskIdFor, retryTaskIdFor, branchFor,
  pieceOfBranch, plainBranchKeys, ownsIssue, claimsOf, peerBlocks, issueRecords, relabelled, buildTakenAgain, needsVerify, duplicatePrs,
  coveredPieces, issueFinished, closesIssue, triedTeams, goesToAnotherTeam, nextTeam, pickBuilder, pieceStatusOf,
  boardStuck, handInMatcher, DEFAULT_TEST_PATTERN, DEFAULT_HELD_PATHS, matchesAny, CHECKLIST_ITEM,
} from './rules.mjs';
import { textsWith, problemText, acceptanceText, checklistFor, PART_HOW, comments } from './texts.mjs';
import { noClaims, memoryStateStore } from './adapters.mjs';

const sha256 = value => createHash('sha256').update(String(value)).digest('hex');
const errorText = error => String(error?.message ?? error).slice(0, 400);
/** The board answered and refused this one call; asking the same again changes nothing (unlike a lost connection). */
const refused = error => [400, 404, 409, 422].includes(error?.status);
/** The board's answer when a task id is already used with another text. */
const ID_USED = /different immutable input/i;
/** Rounds in a row in which the board was read and did not know a piece, before the piece is handed out again. */
const MISSING_ROUNDS = 5;

export const INTAKE_DEFAULTS = Object.freeze({
  holdLabel: 'final-review', goldLabel: 'gold', base: 'main', branchPrefix: 'factory/', excludeIssues: [], shard: null,
  verify: false, direct: false, maxTeams: 1, maxRejections: 2, maxCiFailures: 2, maxChangedLines: 800,
  requireTests: DEFAULT_TEST_PATTERN, heldPaths: DEFAULT_HELD_PATHS, handInFiles: undefined, tasksPerTeam: 4, issueLimit: 500,
  bigIssueChars: 0, parts: false, partDefaults: null, maxTaskMinutes: 0, maxIdleTurns: 0, priority: [],
  ciTimeoutMinutes: 90, ciGraceSeconds: 30, heldCheckMinutes: 10, itemPattern: CHECKLIST_ITEM, events: 100, archive: 300,
});

/** The teams of an observed fleet: machine mN is team N, its a0 the lead, a1.. the builders, the last agent the reviewer. */
export function teamsOf(observation) {
  const per = observation?.plan?.agentsPerMachine ?? 7;
  const seen = new Set((observation?.agents ?? []).map(a => /^m(\d+)-a0$/.exec(a.id ?? '')?.[1]).filter(Boolean).map(Number));
  if (!seen.size) for (let m = 0; m < (observation?.plan?.machines ?? 0); m++) seen.add(m);
  return [...seen].sort((a, b) => a - b).map(id => ({ id, lead: `m${id}-a0`,
    builders: Array.from({ length: Math.max(1, per - 2) }, (_, i) => `m${id}-a${i + 1}`) }));
}

export function createIssueIntake(options) { return new IssueIntake(options); }

export class IssueIntake {
  constructor({ github, board, workspace, ci = null, claims = noClaims(), store = memoryStateStore(), label, taskPrefix,
    texts, teams = teamsOf, log = () => {}, now = () => Date.now(), ...settings } = {}) {
    if (!github || !board || !workspace) throw new TypeError('Issue intake needs github, board and workspace adapters.');
    if (typeof label !== 'string' || !label) throw new TypeError('Issue intake needs the label that hands an issue to the fleet.');
    if (!/^[a-z0-9][a-z0-9-]*-$/i.test(taskPrefix ?? '')) throw new TypeError('Issue intake needs a taskPrefix such as "velita-" (letters, digits, dashes, ending in a dash).');
    this.cfg = { ...INTAKE_DEFAULTS, ...settings, label, taskPrefix };
    if (this.cfg.shard && !(Number.isInteger(this.cfg.shard.of) && this.cfg.shard.of > 0 && Number.isInteger(this.cfg.shard.index) && this.cfg.shard.index >= 0 && this.cfg.shard.index < this.cfg.shard.of)) {
      throw new TypeError('shard must be { of, index } with 0 <= index < of.');
    }
    Object.assign(this, { github, board, workspace, ci, claims, store, teamsOf: teams, logger: log, clock: now });
    this.texts = textsWith(texts);
    this.isHandIn = handInMatcher(this.cfg.handInFiles);
    this.busy = false;
  }

  /* ---------------- records ---------------- */
  load() {
    const state = this.store.read() ?? {};
    this.state = { tasks: {}, archive: [], events: [], ...state };
    return this.state;
  }
  save() { this.store.write(this.state); }
  iso() { return new Date(this.clock()).toISOString(); }
  note(text) {
    this.state.events = [{ at: this.iso(), text }, ...(this.state.events ?? [])].slice(0, this.cfg.events);
    this.lastEvents?.push(text);
    this.logger(text);
  }
  /** A record moving to a new status; a new end starts without the "seen unlabelled" mark of an older one. */
  set(task, status, extra = {}) {
    if (task.status !== status && ENDED.includes(status)) task.unlabelledAt = null;
    Object.assign(task, extra, { status, updatedAt: this.iso() });
  }
  /** What this fleet holds, for other fleets. */
  claimsNow() { return claimsOf(this.state?.tasks ?? this.load().tasks); }
  get records() { return this.state?.tasks ?? this.load().tasks; }

  /**
   * One round. Without an observation of the board (its machines are stopped) only the GitHub side runs: duplicate
   * PRs close, labels are tidied, and the queue is computed. Returns the queue and what happened. `queueKnown` is
   * false when GitHub or the other fleets' claims could not be read: the empty queue then says nothing about the work
   * that waits (`problems` says why).
   */
  async tick({ observation = null } = {}) {
    if (this.busy) return { skipped: true };
    this.load(); // before `busy`: records that cannot be read now fail this round only, not every later one
    this.busy = true;
    this.lastEvents = [];
    let queue = [];
    const problems = [], problem = text => { problems.push(text); this.note(text); return null; };
    try {
      const peers = await Promise.resolve().then(() => this.claims.read()).catch(error => problem(`Could not read other fleets' claims: ${errorText(error)}`));
      // Without other fleets' claims or the list of open PRs, nothing new is taken this round: the next one asks again.
      const open = peers ? await this.onePrPerPiece(peers).catch(error => problem(`Could not list open pull requests: ${errorText(error)}`)) : null;
      // A held PR a person merged counts before the queue is made, so its issue is not built again.
      if (open) await this.checkHeld().catch(error => this.note(`Held PRs: ${errorText(error)}`));
      if (open) await this.closeGold(peers);
      const listed = await this.listIssues().catch(error => problem(`Could not list the issues labelled \`${this.cfg.label}\`: ${errorText(error)}`));
      if (listed?.complete) this.markUnlabelled(listed.numbers);
      if (open && listed) queue = this.workQueue(listed.issues, open, peers);
      if (listed?.complete) await this.tidyLabels(listed.numbers, queue).catch(error => this.note(`Labels: ${errorText(error)}`));
      if (observation) {
        const teams = this.teamsOf(observation);
        this.teamIds = teams.map(team => team.id);
        if (listed?.complete) await this.dropPieces(listed.numbers);
        await this.pauseDropped();
        await this.progress(observation, peers ?? new Map());
        await this.assign(queue, teams);
      }
      return { queueKnown: Boolean(open && listed), problems, queue: queue.filter(p => !p.assigned).map(p => ({ key: p.key, issue: p.issue, item: p.item, kind: p.kind, summary: p.summary })), events: this.lastEvents };
    } finally {
      try { this.save(); await Promise.resolve().then(() => this.claims.publish(claimsOf(this.state.tasks))).catch(error => this.note(`Could not publish claims: ${errorText(error)}`)); this.save(); }
      finally { this.busy = false; }
    }
  }

  /* ---------------- the work queue ---------------- */
  async listIssues() {
    const issues = await this.github.listIssues({ label: this.cfg.label, limit: this.cfg.issueLimit });
    // A full page may hide issues: then nothing counts as unlabelled this round.
    return { issues, numbers: new Set(issues.map(i => i.number)), complete: issues.length < this.cfg.issueLimit };
  }
  /** Ended pieces of issues that are no longer labelled (or closed): putting the label back takes them again. */
  markUnlabelled(labelled) {
    for (const task of Object.values(this.state.tasks)) {
      if (ENDED.includes(task.status) && !task.unlabelledAt && !labelled.has(task.issue)) task.unlabelledAt = this.iso();
    }
  }
  /** Open PRs mapped to their pieces; duplicates closed (the oldest stays) and the pieces they cover dropped. */
  async onePrPerPiece(peers) {
    // A branch of this fleet's own tries is known by name; any other is read from its name, with the pieces this
    // fleet and the others hold for branches named before FACTORY#168.
    const records = [...Object.values(this.state.tasks), ...(this.state.archive ?? [])];
    const own = new Map();
    for (const t of records) for (const b of [t.branch, t.opening?.branch, t.taskId && branchFor(this.cfg.branchPrefix, t.taskId)]) if (b && !own.has(b)) own.set(b, t.key);
    const listed = await this.github.listOpenPrs();
    const naming = { branchPrefix: this.cfg.branchPrefix, taskPrefix: this.cfg.taskPrefix };
    naming.known = new Set([...records.map(t => t.key), ...peers.keys(), ...plainBranchKeys(listed.map(pr => pr.branch), naming)]);
    let open = listed.map(pr => ({ number: pr.number, branch: pr.branch, url: pr.url ?? null, key: own.get(pr.branch) ?? pieceOfBranch(pr.branch, naming) })).filter(pr => pr.key);
    for (const dup of duplicatePrs(open)) {
      await this.github.closePr(dup.number, comments.duplicate(dup.keep, issueOfKey(dup.key)));
      open = open.filter(pr => pr.number !== dup.number);
      this.note(`Closed PR #${dup.number}: it duplicated #${dup.keep}.`);
    }
    // A PR this intake opened without hearing back (the call or the process ended first) is its own, not another try's.
    for (const task of Object.values(this.state.tasks)) {
      if (task.status !== 'pr' || task.pr || !task.opening) continue;
      const pr = open.find(value => value.branch === task.opening.branch);
      if (!pr) continue;
      this.set(task, 'ci', { ...task.opening, opening: null, pr: pr.number, prUrl: pr.url, openedAt: this.iso(), ci: null });
      this.note(`Found PR #${pr.number}, opened for ${task.taskId} before.`);
    }
    for (const { task, why } of coveredPieces(this.state.tasks, open, peers, { shard: this.cfg.shard })) {
      this.set(task, 'dropped', { droppedAt: this.iso(), boardPaused: false, note: why, ...forgetPr(task) });
      this.note(`${task.taskId}: dropped, ${why}.`);
    }
    this.save();
    return open;
  }
  /** The pieces to hand out, in order: build pieces first, then gold checks of issues whose build pieces all ended. */
  workQueue(issues, open, peers) {
    const { cfg } = this, tasks = this.state.tasks, queue = [];
    const covered = key => open.some(pr => pr.key === key) || peerBlocks(key, peers.get(key));
    for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
      if (cfg.excludeIssues.includes(issue.number) || !ownsIssue(cfg.shard, issue.number)) continue;
      const { keys, open: pieces } = issuePieces(issue, { itemPattern: cfg.itemPattern });
      for (const piece of pieces) {
        const old = tasks[piece.key];
        if (covered(piece.key) || !buildTakenAgain(old, cfg)) continue;
        queue.push({ ...piece, kind: 'build', attempt: old ? (old.attempt ?? 1) + 1 : 1, ...nextRound(old) });
      }
      if (!cfg.verify || queue.some(p => p.issue === issue.number) || open.some(pr => issueOfKey(pr.key) === issue.number && !isVerifyKey(pr.key))) continue;
      const view = issueRecords(issue.number, tasks, peers);
      const records = keys.map(k => view.find(r => r.key === k)).filter(Boolean);
      const vkey = verifyKey(issue.number), vold = tasks[vkey];
      if (covered(vkey) || !needsVerify(records, vold, cfg)) continue;
      const builders = records.map(r => r.team).filter(t => Number.isInteger(t));
      const round = nextRound(vold, ['merged', 'already-fixed'].includes(vold?.status));
      queue.push({ key: vkey, kind: 'verify', issue: issue.number, title: issue.title, body: issue.body ?? '', url: issue.url ?? null,
        item: null, severity: null, summary: `Gold check: ${issue.title}`, attempt: vold ? (vold.attempt ?? 1) + 1 : 1,
        ...round, avoid: [...new Set([...builders, ...round.avoid])] });
    }
    return this.order(queue);
  }
  order(queue) {
    if (typeof this.cfg.order === 'function') return this.cfg.order(queue);
    const rank = p => { const i = this.cfg.priority.indexOf(p.issue); return i >= 0 ? i : 1e6; };
    return queue.sort((a, b) => rank(a) - rank(b) || a.issue - b.issue);
  }
  /** An issue whose pieces all ended leaves the list: the label comes off, and putting it back hands it over again. */
  async tidyLabels(labelled, queue) {
    for (const number of labelled) {
      if (this.cfg.excludeIssues.includes(number) || !ownsIssue(this.cfg.shard, number) || queue.some(p => p.issue === number)) continue;
      const records = Object.values(this.state.tasks).filter(t => t.issue === number);
      if (!issueFinished(records, this.cfg)) continue;
      try { await this.github.labels(number, { remove: [this.cfg.label] }); }
      catch (error) { this.note(`Could not take the label off #${number}: ${errorText(error)}`); continue; }
      for (const t of records) t.unlabelledAt = this.iso();
      this.note(`#${number}: every piece ended (${[...new Set(records.map(t => t.status))].join(', ')}); took the \`${this.cfg.label}\` label off. Putting it back hands it over again.`);
      this.save();
    }
  }
  /** Pieces whose issue was closed or lost its label leave the board before a PR is opened. */
  async dropPieces(labelled) {
    for (const task of Object.values(this.state.tasks)) {
      if (!['assigned', 'working', 'review'].includes(task.status) || labelled.has(task.issue)) continue;
      const issue = await this.github.viewIssue(task.issue).catch(() => null);
      if (!issue || (issue.state === 'OPEN' && issue.labels.includes(this.cfg.label))) continue;
      this.set(task, 'dropped', { droppedAt: this.iso(), boardPaused: false, note: 'the issue was closed or lost its label' });
      this.note(`${task.taskId}: #${task.issue} was closed or is no longer labelled \`${this.cfg.label}\`; dropped.`);
    }
    this.save();
  }
  /** Dropped pieces whose board task may still run, and board tasks a person cancelled or retried: pause each one once. */
  async pauseDropped() {
    for (const task of Object.values(this.state.tasks).filter(t => t.status === 'dropped' && !t.boardPaused)) {
      try { await this.board.pause(task.taskId); }
      catch (error) {
        this.note(`Could not pause ${task.taskId} on the board: ${errorText(error)}`);
        if (!refused(error)) return; // the board cannot be reached
      }
      // A task the board refuses to pause is one it does not have (a new run): nothing is left to pause.
      task.boardPaused = true;
    }
    for (const taskId of [...(this.state.toPause ?? [])]) {
      try { await this.board.pause(taskId); }
      catch (error) { this.note(`Could not pause ${taskId} on the board: ${errorText(error)}`); if (!refused(error)) break; }
      this.state.toPause = this.state.toPause.filter(id => id !== taskId);
    }
    this.save();
  }

  /* ---------------- task actions from the fleet's controls (FACTORY#160) ---------------- */
  /** The piece behind a board task id (any try of it), or its key. */
  pieceOf(taskId) {
    const tasks = Object.values(this.records);
    return tasks.find(t => t.taskId === taskId) ?? tasks.find(t => t.baseTaskId === taskId || t.key === taskId) ?? null;
  }
  /** A board task to pause once the board can be reached (the next round with an observation). */
  pauseLater(taskId) { this.state.toPause = [...new Set([...(this.state.toPause ?? []), taskId])]; }
  #actionTarget(taskId) {
    if (this.busy) throw Object.assign(new Error('The intake is in a round right now.'), { busy: true });
    this.load();
    const task = this.pieceOf(taskId);
    if (!task) throw new Error(`${taskId} is not a piece this intake handed out.`);
    return task;
  }
  /**
   * Closes a PR of this intake. An error that came after GitHub closed it is none. Returns what became of it,
   * 'CLOSED' or 'MERGED' (by a person, in between), and throws while it is still open.
   */
  async closePr(number, comment) {
    try { await this.github.closePr(number, ...(comment ? [comment] : [])); return 'CLOSED'; }
    catch (error) {
      const state = await this.github.viewPr(number).then(pr => pr.state, () => null);
      if (state === 'CLOSED' || state === 'MERGED') return state;
      throw new Error(`Could not close PR #${number}: ${errorText(error)}`);
    }
  }
  /**
   * Closes the PR of a piece a person cancels or sends round again. While it stays open nothing else changes: the next
   * try would count as its duplicate. The error then carries `busy`, so the operator asks again in its next round, and
   * the piece does not merge in between.
   */
  async #closeForPerson(task, comment) {
    let state;
    try {
      const number = task.pr ?? (task.opening && (await this.github.listOpenPrs()).find(pr => pr.branch === task.opening.branch)?.number);
      if (!number) return;
      state = await this.closePr(number, comment);
    } catch (error) {
      task.closing ??= {};
      this.save();
      throw Object.assign(new Error(`${task.taskId} is unchanged for now: ${errorText(error)}`), { busy: true });
    }
    if (state !== 'MERGED') return;
    this.set(task, 'merged', { mergedAt: this.iso(), closing: null });
    this.save();
    throw new Error(`${task.taskId} is finished: PR #${task.pr} was merged.`);
  }
  /**
   * A person cancels a piece: its board task is paused, an open PR of it closes, and it waits for a person like a
   * handed-back piece (the label comes off once the issue has nothing else open; putting it back hands it over again).
   * Returns what happened, in plain words.
   */
  async cancelTask(taskId, { by = null } = {}) {
    const task = this.#actionTarget(taskId);
    if (ENDED.includes(task.status)) throw new Error(`${task.taskId} already ended (${task.status}); there is nothing to cancel.`);
    const who = by ? ` by ${by}` : '';
    await this.#closeForPerson(task, comments.cancelledPr(task, who));
    this.pauseLater(task.taskId);
    this.set(task, 'handed-back', { handedBackAt: this.iso(), cancelledAt: this.iso(), cancelledBy: by, note: `cancelled${who}`, roundTeams: triedTeams(task), ci: null, ...forgetPr(task) });
    this.save();
    await this.github.comment(task.issue, comments.cancelled(task, who, this.cfg.label)).catch(() => {});
    this.note(`${task.taskId}: cancelled${who}.`);
    this.save();
    return `${task.taskId} (#${task.issue}) is cancelled${who}: its board task is paused and it waits for a person. Putting the \`${this.cfg.label}\` label back on #${task.issue} hands it over again.`;
  }
  /**
   * A person sends a piece round again: its board task is paused, an open PR of it closes, and it goes back on the
   * queue as a new try. With `freshTeam` the teams that tried it are avoided (unless every team did). The issue gets
   * its label back, so the intake takes the piece in its next round.
   */
  async retryTask(taskId, { freshTeam = false, by = null } = {}) {
    const task = this.#actionTarget(taskId);
    if (DONE.includes(task.status)) throw new Error(`${task.taskId} is finished (${task.status}); label #${task.issue} again to build it again.`);
    const who = by ? ` by ${by}` : '', tried = triedTeams(task);
    await this.#closeForPerson(task, comments.retriedPr(task, who));
    if (!ENDED.includes(task.status) || task.status === 'held') this.pauseLater(task.taskId);
    await this.github.labels(task.issue, { add: [this.cfg.label] }).catch(error => this.note(`Could not label #${task.issue}: ${errorText(error)}`));
    this.set(task, 'requeued', { requeuedAt: this.iso(), retriedBy: by, note: `sent round again${who}${freshTeam ? ' to a fresh team' : ''}`,
      roundTeams: freshTeam ? tried : [], avoid: freshTeam ? [...new Set([...(task.avoid ?? []), ...tried])] : [], ci: null, ...forgetPr(task) });
    this.save();
    await this.github.comment(task.issue, comments.retried(task, who, freshTeam)).catch(() => {});
    this.note(`${task.key}: sent round again${who}${freshTeam ? `, to a team other than ${tried.join(', ') || 'the last'}` : ''}.`);
    this.save();
    return `${task.taskId} (#${task.issue}) goes round again${who}${freshTeam ? ' with a fresh team' : ''}: the intake hands it out in its next round with the board up.`;
  }
  /**
   * The machine of a team was stopped for good while the team still had pieces: they go back on the queue for the other
   * teams. The team did not fail them, so it does not count as a try. Returns the board tasks it let go.
   */
  releaseTeam(team, why) {
    if (this.busy) return [];
    this.load();
    const open = Object.values(this.state.tasks).filter(t => t.team === team && ['assigned', 'working', 'review'].includes(t.status));
    for (const task of open) {
      this.pauseLater(task.taskId);
      this.set(task, 'requeued', { requeuedAt: this.iso(), note: why, ci: null, ...forgetPr(task) });
      this.note(`${task.taskId}: ${why}; another team takes it.`);
    }
    if (open.length) this.save();
    return open.map(task => task.taskId);
  }

  /* ---------------- handing out ---------------- */
  isBig(piece) { return Boolean(this.cfg.bigIssueChars) && !piece.item && (piece.body ?? '').length > this.cfg.bigIssueChars; }
  /** FACTORY's own limits for a piece (FACTORY#139), and for a big issue the settings of its parts (#141/#142). */
  boardLimits(piece) {
    const { cfg } = this, limits = {};
    if (cfg.maxTaskMinutes) limits.maxTaskMinutes = cfg.maxTaskMinutes;
    if (cfg.maxIdleTurns) limits.maxIdleTurns = cfg.maxIdleTurns;
    if (Object.keys(limits).length) limits.releaseTo = 'supervisor';
    if (cfg.parts && this.isBig(piece)) {
      limits.partInstructions = [PART_HOW, this.texts.checks, this.texts.held, ...this.texts.rules].join('\n');
      limits.partDefaults = { maxIdleTurns: cfg.maxIdleTurns || 40, partMinutes: 90, maxAttempts: 3, maxRejections: 2, ...(cfg.partDefaults ?? {}) };
    }
    return limits;
  }
  async assign(queue, teams) {
    if (!teams.length) return;
    const ids = teams.map(t => t.id);
    for (const piece of queue) {
      const team = nextTeam(this.state.tasks, ids, this.cfg.tasksPerTeam, piece.avoid ?? []);
      if (team === null) { if (nextTeam(this.state.tasks, ids, this.cfg.tasksPerTeam) === null) return; continue; }
      const { lead, builders } = teams.find(t => t.id === team);
      const taskId = taskIdFor(this.cfg.taskPrefix, piece), verify = piece.kind === 'verify', big = this.isBig(piece);
      const assignee = this.cfg.direct && !big ? pickBuilder(this.state.tasks, builders) ?? lead : lead;
      try {
        await this.board.assign({ taskId, assignee,
          problem: problemText(this.texts, piece, { taskId, branch: branchFor(this.cfg.branchPrefix, taskId), team, lead, assignee, big, parts: this.cfg.parts }),
          acceptance: acceptanceText(piece),
          verificationPolicy: { mode: 'review-only', reason: 'The reviewer judges the change; CI runs on the pull request afterwards, and it merges only when CI is green.' },
          ...this.boardLimits(piece), checklist: checklistFor(piece) });
      } catch (error) {
        if (refused(error)) {
          // Only this piece is refused; the others still go out.
          this.note(`The board refused ${taskId}: ${errorText(error)}`);
          // Its id is used with another text (the answer to an earlier try was lost): that task stops, and the next
          // round hands the piece out as a new try, with an id of its own.
          if (ID_USED.test(error.message)) {
            this.pauseLater(taskId);
            this.#record(piece, { team: null, assignee: null, taskId, status: 'requeued', requeuedAt: this.iso(), note: 'its board task id was already used' });
            this.save();
          }
          continue;
        }
        if (!/already|exists/i.test(error.message)) { this.note(`Could not assign ${taskId}: ${errorText(error)}`); return; }
      }
      piece.assigned = true;
      this.#record(piece, { team, assignee, taskId, status: 'assigned', assignedAt: this.iso() });
      this.save();
      await this.board.message(assignee, { id: `assign-${sha256(taskId).slice(0, 16)}`,
        text: `New piece on the board for ${assignee === lead ? 'your team' : 'you'}: ${taskId} (${this.texts.app} #${piece.issue}${verify ? ', gold check' : ''}). Claim it with factory_workflow {action:"claim", taskId:"${taskId}"} and follow its problem text.` }).catch(() => {});
      this.note(`Assigned ${taskId} to team ${team}${assignee !== lead ? ` (${assignee})` : ''}${verify ? ' (gold check)' : ''}.`);
    }
  }

  /** A new record for a piece; the one of its last try goes to the archive. */
  #record(piece, values) {
    const old = this.state.tasks[piece.key];
    if (old) this.state.archive = [...(this.state.archive ?? []), { ...old, archivedAt: this.iso() }].slice(-this.cfg.archive);
    this.state.tasks[piece.key] = { key: piece.key, kind: piece.kind, issue: piece.issue, item: piece.item, summary: piece.item ? piece.summary : piece.title,
      baseTaskId: values.taskId, updatedAt: this.iso(), attempt: piece.attempt ?? 1,
      rejections: 0, ciFailures: 0, roundTeams: piece.roundTeams ?? [], avoid: piece.avoid ?? [], unlabelledAt: null, ...values };
  }

  /* ---------------- board progress ---------------- */
  async progress(observation, peers) {
    const flows = new Map((observation.workflows ?? []).map(w => [w.taskId, w]));
    for (const task of Object.values(this.state.tasks)) {
      try {
        if (ENDED.includes(task.status)) continue;
        if (task.status === 'ci') { await this.pollCi(task, peers); this.save(); continue; }
        const w = flows.get(task.taskId);
        const stuck = boardStuck(w);
        if (stuck) { await this.handBack(task, stuck); this.save(); continue; }
        if (!w) { if (Array.isArray(observation.workflows)) this.missing(task); this.save(); continue; }
        if (task.missingRounds) task.missingRounds = 0;
        const rejections = await this.board.rejections(task.taskId).catch(() => 0);
        task.rejections = Math.max(task.rejections ?? 0, rejections);
        if (task.rejections >= this.cfg.maxRejections && !ACCEPTED.includes(w.status)) {
          await this.handBack(task, `its reviewer rejected it ${task.rejections} times. Last findings: ${JSON.stringify(w.review?.findings ?? w.review?.rationale ?? '').slice(0, 800)}`);
          this.save();
          continue;
        }
        const status = pieceStatusOf(w.status);
        if (status !== task.status) this.set(task, status);
        task.boardStatus = w.status; task.checklist = w.checklist ?? null;
        if (status === 'pr' && !task.pr) await this.openPullRequest(task, w.candidate, w.review, peers);
      } catch (error) { this.note(`${task.key}: ${errorText(error)}`); }
      this.save();
    }
  }

  /** The board was read and does not know this piece (a new run starts with an empty board): nobody works on it. */
  missing(task) {
    task.missingRounds = (task.missingRounds ?? 0) + 1;
    if (task.missingRounds < MISSING_ROUNDS) return;
    this.set(task, 'requeued', { requeuedAt: this.iso(), missingRounds: 0, note: 'the board does not know it any more', ci: null, ...forgetPr(task) });
    this.note(`${task.taskId}: the board does not know it any more (${MISSING_ROUNDS} rounds in a row); it is handed out again.`);
  }

  /* ---------------- one pull request per accepted hand-in ---------------- */
  async openPullRequest(task, candidate, verdict, peers) {
    if (!candidate?.id) return;
    const files = await this.board.candidateFiles(candidate.id);
    const named = re => files.find(f => re.test(f.path))?.path;
    const patchPath = named(/(^|\/)SWARM\.patch$/);
    // A gold check's evidence may come as SWARM_NOTE.md (an older name): its reviewer accepted it.
    const verifyPath = named(/(^|\/)SWARM_VERIFY\.md$/) ?? (task.kind === 'verify' ? named(/(^|\/)SWARM_NOTE\.md$/) : undefined);
    const review = verdict ?? candidate.review ?? {};
    if (verifyPath) task.evidence = (await this.board.readFile(candidate.id, verifyPath)).slice(0, 12000);
    // A hand-in that changes nothing: its reviewer accepted that every point is already met on main.
    const unchanged = async reason => {
      if (verifyPath) return this.completePiece(task, review, peers);
      const notePath = named(/(^|\/)SWARM_NOTE\.md$/);
      if (!notePath) return this.failPiece(task, reason);
      const text = (await this.board.readFile(candidate.id, notePath)).slice(0, 6000);
      await this.github.comment(task.issue, comments.alreadyFixed(task, text));
      this.set(task, 'already-fixed', { doneAt: this.iso() });
      this.note(`${task.taskId}: already met on main, noted on #${task.issue}.`);
    };
    if (!patchPath) return unchanged(`The accepted hand-in has no SWARM.patch (files: ${files.map(f => f.path).slice(0, 20).join(', ')}).`);
    const patchBytes = await this.board.readBytes?.(candidate.id, patchPath);
    const patch = patchBytes?.toString('utf8') ?? await this.board.readFile(candidate.id, patchPath);
    const branch = branchFor(this.cfg.branchPrefix, task.taskId);
    const staged = await this.workspace.stage({ branch, patch, ...(patchBytes ? { patchBytes } : {}), isHandIn: this.isHandIn });
    if (staged.status === 'conflict') return this.failPiece(task, `SWARM.patch does not apply to current ${this.cfg.base}: ${staged.detail}`);
    try {
      const { changed, lines } = staged;
      if (!changed.length) return await unchanged(`SWARM.patch changes nothing on current ${this.cfg.base}.`);
      const hold = changed.filter(p => matchesAny(this.cfg.heldPaths, p));
      if (lines > this.cfg.maxChangedLines) return await this.failPiece(task, `The change has ${lines} changed lines; keep one piece under ${this.cfg.maxChangedLines}.`);
      if (this.cfg.requireTests && !changed.some(p => this.cfg.requireTests.test(p))) return await this.failPiece(task, 'The change has no tests. Every pull request needs a test that fails before and passes after it.');
      const title = `${String(task.summary).replace(/\s+/g, ' ').slice(0, 90)} (#${task.issue})`;
      const sha = await staged.commit(title, `${task.item ? `Checklist item \`${task.item}\` of` : 'Refs'} #${task.issue}. Built by a FACTORY fleet and accepted by its reviewer (task ${task.taskId}).`);
      // Written down before the PR is asked for: when the answer is lost, the next round knows the PR as this piece's own.
      task.opening = { branch, sha, changed, lines, hold: hold.length ? hold : null };
      this.save();
      const pr = await this.github.createPr({ branch, base: this.cfg.base, title, body: comments.prBody(task, review, changed, lines, hold.length ? hold : null, task.evidence, this.texts),
        labels: [this.cfg.label, ...(hold.length ? [this.cfg.holdLabel] : [])], draft: hold.length > 0 });
      this.set(task, 'ci', { ...task.opening, opening: null, pr: pr.number, prUrl: pr.url, openedAt: this.iso(), ci: null });
      this.note(`Opened ${pr.url} for ${task.taskId}.`);
    } finally { await staged.discard(); }
  }
  /** The app's CI steps (if any), then GitHub's own checks, then merge or hold. */
  async pollCi(task, peers) {
    // Its PR is being closed. Without a reason a person asked for it (#closeForPerson), and the operator asks again.
    if (task.closing) return task.closing.reason ? this.rejectPr(task) : undefined;
    // What a person did with the PR counts, however long CI still takes.
    const pr = await this.github.viewPr(task.pr);
    if (pr.state === 'MERGED') { this.set(task, 'merged', { mergedAt: task.mergedAt ?? this.iso() }); return; }
    if (pr.state === 'CLOSED') return this.handBack(task, `its PR #${task.pr} was closed without merging`);
    if (this.ci) {
      if (!task.ci) {
        const handle = await this.ci.start({ key: task.key, issue: task.issue, pr: task.pr, branch: task.branch, sha: task.sha, changed: task.changed });
        if (!handle) return;
        task.ci = { handle, startedAt: this.iso(), status: 'running' };
        await this.github.setStatus(task.sha, 'pending', `Running: ${handle.what ?? 'CI'}`).catch(() => {});
        this.note(`CI started for PR #${task.pr}.`);
        return;
      }
      if (task.ci.status === 'running') {
        const result = await this.ci.poll(task.ci.handle, task);
        if (!['passed', 'failed'].includes(result?.status)) {
          if (this.clock() - Date.parse(task.ci.startedAt) > this.cfg.ciTimeoutMinutes * 60000) {
            // The old run is stopped first (when the ci adapter can), so two runs never work on the same PR.
            await Promise.resolve().then(() => this.ci.cancel?.(task.ci.handle, task)).catch(error => this.note(`Could not stop the old CI run of PR #${task.pr}: ${errorText(error)}`));
            task.ci = null;
            this.note(`CI for PR #${task.pr} took too long; starting it again.`);
          }
          return;
        }
        Object.assign(task.ci, { status: result.status, summary: String(result.summary ?? '').slice(-3000), endedAt: this.iso() });
        await this.github.setStatus(task.sha, result.status === 'passed' ? 'success' : 'failure', result.status === 'passed' ? 'Green' : `Failed: ${task.ci.summary.split('\n')[0]}`).catch(() => {});
      }
      if (task.ci.status === 'failed') return this.rejectPr(task, `CI failed on PR #${task.pr}:\n${task.ci.summary}`, comments.ciFailed(task.ci.summary));
    }
    return this.maybeMerge(task, pr);
  }
  /**
   * A PR that cannot merge is closed before its piece goes back: while it is open, the next try would count as its
   * duplicate. When GitHub does not close it, the record stays as it is and the next round goes on from here.
   */
  async rejectPr(task, reason, comment) {
    if (!task.closing) {
      task.closing = { reason };
      this.save();
      if (comment) await this.github.comment(task.pr, comment).catch(() => {});
    }
    if (await this.closePr(task.pr) === 'MERGED') { this.set(task, 'merged', { mergedAt: this.iso(), closing: null }); return; }
    return this.failPiece(task, task.closing.reason);
  }
  /** GitHub's checks do not finish: say so once. The piece still merges when they do, or a person settles the PR. */
  async waitForChecks(task, reason) {
    task.waiting ??= { since: this.iso() };
    const minutes = Math.floor((this.clock() - Date.parse(task.waiting.since)) / 60000);
    if (task.waiting.told || minutes < this.cfg.ciTimeoutMinutes) return;
    task.waiting.told = this.iso();
    this.save();
    await this.github.comment(task.issue, comments.ciSilent(task, minutes, reason)).catch(() => {});
    this.note(`GitHub's checks on PR #${task.pr} (${task.taskId}) have not finished for ${minutes} minutes${reason ? ` (${reason})` : ''}; a person should look at it.`);
  }
  async maybeMerge(task, pr) {
    const checks = await this.github.checks(task.sha, { openedAt: task.openedAt, now: this.clock(), minWaitMs: (this.cfg.ciGraceSeconds ?? 30) * 1000 });
    if (checks.wait) return this.waitForChecks(task, checks.reason);
    if (!checks.ok) return this.rejectPr(task, checks.reason ?? 'GitHub CI failed.');
    if (pr.head !== task.sha) return this.rejectPr(task, 'The PR changed after CI checked it; only what CI checked is merged.');
    if (pr.mergeable === 'CONFLICTING') return this.rejectPr(task, `The PR conflicts with ${this.cfg.base}; rebase the change on current ${this.cfg.base}.`);
    if (pr.mergeable === 'UNKNOWN') return; // GitHub is still working it out
    if (task.hold?.length) {
      this.set(task, 'held', { heldAt: this.iso(), heldCheckedAt: this.iso() });
      this.save(); // before the comments: a process that ends here must not write them again
      await this.github.comment(task.pr, comments.heldPr(task.hold)).catch(() => {});
      await this.github.labels(task.issue, { add: [this.cfg.holdLabel] }).catch(() => {});
      await this.github.comment(task.issue, comments.heldIssue(task, task.hold, this.texts)).catch(() => {});
      this.note(`Held PR #${task.pr} (${task.taskId}) for ${this.texts.finalReview}: it changes ${task.hold.join(', ').slice(0, 200)}.`);
      return;
    }
    await this.github.mergePr(task.pr, task.sha);
    this.set(task, 'merged', { mergedAt: this.iso() });
    this.save();
    await this.github.comment(task.issue, comments.merged(task, this.cfg.verify)).catch(() => {});
    this.note(`Merged PR #${task.pr} (${task.taskId}).`);
  }
  /** A held PR a person merged counts as merged (so its gold check follows); one they closed stays with them. */
  async checkHeld() {
    for (const task of Object.values(this.state.tasks)) {
      if (task.status !== 'held' || !task.pr || this.clock() - Date.parse(task.heldCheckedAt ?? 0) < this.cfg.heldCheckMinutes * 60000) continue;
      task.heldCheckedAt = this.iso();
      const pr = await this.github.viewPr(task.pr);
      if (pr.state === 'MERGED') { this.set(task, 'merged', { mergedAt: this.iso() }); this.note(`Held PR #${task.pr} (${task.taskId}) was merged by a person.`); }
    }
    this.save();
  }
  async failPiece(task, reason) {
    task.ciFailures = (task.ciFailures ?? 0) + 1;
    if (task.ciFailures >= this.cfg.maxCiFailures) return this.handBack(task, `its accepted work failed the merge checks ${task.ciFailures} times. Last time: ${reason.slice(0, 600)}`);
    // Its team's machine stopped (or is about to): the builder would never get it, so another team starts over.
    if (this.teamIds?.length && !this.teamIds.includes(task.team)) {
      this.set(task, 'requeued', { requeuedAt: this.iso(), note: reason.slice(0, 1000), ci: null, ...forgetPr(task) });
      this.note(`${task.key}: merge checks failed and team ${task.team} takes no more work; another team takes it.`);
      return;
    }
    // One more try: a fresh board task for the same builder, with what went wrong. The old PR belongs to the old try.
    const retryId = retryTaskIdFor(task.baseTaskId ?? task.taskId, task.ciFailures + 1);
    const assignee = task.assignee;
    try {
      await this.board.assign({ taskId: retryId, assignee,
        problem: `Your accepted hand-in for ${task.taskId} (${this.texts.app} #${task.issue}) could not be merged:\n\n${reason.slice(0, 4000)}\n\nFix this on a fresh branch from current origin/${this.cfg.base} and hand in a new SWARM.patch (same rules as ${task.taskId}).`,
        acceptance: 'The same acceptance as the original task, and the problem above is fixed.',
        verificationPolicy: { mode: 'review-only', reason: 'The reviewer judges the fix; CI runs on the pull request afterwards.' } });
    } catch (error) { if (!/exist|already/i.test(error.message)) { this.note(`Could not reassign ${retryId}: ${errorText(error)}`); return this.handBack(task, `it could not be sent back for a fix: ${errorText(error)}`); } }
    this.set(task, 'assigned', { assignedAt: this.iso(), taskId: retryId, ci: null, lastFailure: reason.slice(0, 1000), ...forgetPr(task) });
    this.save();
    await this.board.message(assignee, { id: `assign-${sha256(retryId).slice(0, 16)}`,
      text: `Your piece came back as ${retryId} (${this.texts.app} #${task.issue}): it could not be merged. Claim it with factory_workflow {action:"claim", taskId:"${retryId}"} and follow its problem text.` }).catch(() => {});
    this.note(`${task.key}: merge checks failed, sent back to team ${task.team} as ${retryId}.`);
  }
  /** A fresh team takes a failed piece while fewer than maxTeams tried it; then it waits for a person. */
  async handBack(task, why) {
    // A pause that fails is tried again later: a board task left running would be built next to the fresh team's.
    await this.board.pause(task.taskId).catch(error => { this.note(`Could not pause ${task.taskId} on the board: ${errorText(error)}`); if (!refused(error)) this.pauseLater(task.taskId); });
    if (goesToAnotherTeam(task, this.cfg.maxTeams)) {
      const tried = triedTeams(task);
      this.set(task, 'requeued', { requeuedAt: this.iso(), note: why, roundTeams: tried, avoid: [...new Set([...(task.avoid ?? []), ...tried])], ci: null, ...forgetPr(task) });
      this.save(); // before the comment: a process that ends here must not write it again
      await this.github.comment(task.issue, comments.anotherTeam(task, why, tried.length, this.cfg.maxTeams)).catch(() => {});
      this.note(`${task.key}: ${why.slice(0, 160)}; a fresh team takes it (try ${tried.length + 1} of ${this.cfg.maxTeams}).`);
      return;
    }
    const finalReview = this.cfg.maxTeams > 1;
    const tried = triedTeams(task).length;
    this.set(task, 'handed-back', { handedBackAt: this.iso(), note: why, roundTeams: triedTeams(task), closing: null });
    this.save();
    await this.github.comment(task.issue, finalReview ? comments.finalReview(task, why, tried, this.texts) : comments.handedBack(task, why)).catch(() => {});
    if (finalReview) await this.github.labels(task.issue, { add: [this.cfg.holdLabel] }).catch(() => {});
    this.note(`${finalReview ? 'Waits for the final review' : 'Handed back'}: ${task.key}: ${why.slice(0, 200)}`);
  }
  /** The reviewer accepted SWARM_VERIFY.md without a change: a gold check (or a piece that finishes the issue) closes it. */
  async completePiece(task, review, peers) {
    this.set(task, 'verified', { doneAt: this.iso() });
    const records = issueRecords(task.issue, this.state.tasks, peers);
    const body = comments.evidence(task, review.reviewer ?? review.by ?? `team ${task.team}`, String(task.evidence ?? '').slice(0, 9000), review.rationale);
    if (!closesIssue(task, records)) {
      await this.github.comment(task.issue, body).catch(() => {});
      this.note(`${task.taskId}: every point met on ${this.cfg.base} (more of #${task.issue} is still open or needs its gold check).`);
      return;
    }
    task.toClose = { text: `${body}\n\n${comments.gold(this.texts)}` };
    this.save();
    await this.closeIssue(task);
  }
  /** The label, the evidence (once) and then the closing itself; what GitHub refuses is tried again in the next round. */
  async closeIssue(task) {
    await this.github.labels(task.issue, { add: [this.cfg.goldLabel], remove: [this.cfg.label] }).catch(() => {});
    if (!task.toClose.told) {
      await this.github.comment(task.issue, task.toClose.text);
      task.toClose.told = true;
      this.save();
    }
    await this.github.closeIssue(task.issue);
    Object.assign(task, { closedAt: this.iso(), toClose: null });
    this.note(`#${task.issue}: gold, closed with the team's evidence (${task.taskId}).`);
  }
  /** Issues whose gold check passed in an earlier round and that GitHub did not close then. */
  async closeGold(peers) {
    for (const task of Object.values(this.state.tasks)) {
      if (task.status !== 'verified' || !task.toClose || !closesIssue(task, issueRecords(task.issue, this.state.tasks, peers))) continue;
      await this.closeIssue(task).catch(error => this.note(`Could not close #${task.issue}: ${errorText(error)}`));
      this.save();
    }
  }
}

/** A piece taken again: one let go continues its round; one labelled again (or a gold check whose fix merged) starts a new one. */
function nextRound(old, fresh = false) {
  if (!old) return { roundTeams: [], avoid: [] };
  if (RELEASED.includes(old.status) && !fresh) return { roundTeams: old.roundTeams ?? [], avoid: old.avoid ?? [] };
  return { roundTeams: [], avoid: [...new Set([...(old.avoid ?? []), ...triedTeams(old)])] };
}
/** A record without the PR of an earlier try (keeping it made a retry look as if its PR was already open). */
export const forgetPr = task => ({ pr: null, prUrl: null, sha: null, branch: null, openedAt: null, changed: null, hold: null,
  opening: null, closing: null, waiting: null,
  previousPrs: [...(task.previousPrs ?? []), ...(task.pr ? [task.pr] : [])] });

export { ACTIVE, ENDED, RELEASED, WAITING, DONE, relabelled };
