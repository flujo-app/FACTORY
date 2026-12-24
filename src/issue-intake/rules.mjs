// The rules of issue intake (flujo-app/FACTORY#136), without any GitHub, board or git calls: what a piece is, which
// pieces are free, who holds what across fleets, when an issue needs its gold check, which team takes a piece next.
// Everything here is a pure function of plain records, so the rules can be tested without a fleet.

/** Where a piece stands. One record per piece key in the intake's state. */
export const ACTIVE = Object.freeze(['assigned', 'working', 'review', 'pr', 'ci']);
/** Let go: the fleet stopped working on it (the issue lost its label) or handed it to another team of its own. */
export const RELEASED = Object.freeze(['dropped', 'requeued']);
/** Waiting for a person: a PR held unmerged for the final review, or a piece every allowed team failed. */
export const WAITING = Object.freeze(['held', 'handed-back']);
/** Finished: merged, found already met on main, or checked point by point (gold). */
export const DONE = Object.freeze(['merged', 'already-fixed', 'verified']);
export const STATUSES = Object.freeze([...ACTIVE, ...RELEASED, ...WAITING, ...DONE]);
export const ENDED = Object.freeze([...RELEASED, ...WAITING, ...DONE]);
/** Board statuses of a task whose hand-in the reviewer accepted. */
export const ACCEPTED = Object.freeze(['accepted', 'delivered']);
/** Statuses that keep a team's builders busy (a piece whose PR is open no longer needs them). */
const HOLDS_TEAM = ['assigned', 'working', 'review'];

/** A checklist line of a review issue: `- [ ] **severity** · summary (`item-id`)`. */
export const CHECKLIST_ITEM = /^- \[( |x)\] \*\*(\w+)\*\* · (.+?) \(`([a-z0-9-]+)`\)\s*$/gm;

export const verifyKey = issue => `${issue}:verify`;
export const issueOfKey = key => Number(String(key).split(':')[0]);
export const isVerifyKey = key => String(key).endsWith(':verify');

/** The pieces of one issue: each checklist item of a review issue, or the whole issue. */
export function issuePieces(issue, { itemPattern = CHECKLIST_ITEM } = {}) {
  const body = issue.body ?? '';
  const pattern = new RegExp(itemPattern.source, itemPattern.flags.includes('g') ? itemPattern.flags : `${itemPattern.flags}g`);
  const items = [...body.matchAll(pattern)];
  const base = { issue: issue.number, title: issue.title, body, url: issue.url ?? null };
  if (!items.length) return { keys: [String(issue.number)], open: [{ ...base, key: String(issue.number), item: null, severity: null, summary: issue.title }] };
  return {
    keys: items.map(m => `${issue.number}:${m[4]}`),
    open: items.filter(m => m[1] === ' ').map(m => ({ ...base, key: `${issue.number}:${m[4]}`, item: m[4], severity: m[2], summary: m[3] })),
  };
}

/**
 * What separates a try from the piece's name in a task id or branch. A checklist item id (`[a-z0-9-]+`) and a task
 * prefix cannot contain it, so an item called `a1` or `fix-r2` is never read as a try (FACTORY#168).
 */
export const TRY_SEPARATOR = '.';
const TRY_SUFFIX = /\.[ar]\d+$/;
/** Before FACTORY#168 a try was `-aN` / `-rN`, which an item id can also end in. */
const OLD_TRY_SUFFIX = /(^|-)[ar]\d+$/;

/** The board task of a piece. A piece taken again gets a new task (`.a2`, ...): the old one is paused and its id used up. */
export function taskIdFor(prefix, piece) {
  const attempt = piece.attempt ?? 1;
  return `${prefix}${piece.issue}${piece.kind === 'verify' ? '-gold' : ''}${piece.item ? `-${piece.item}` : ''}`.slice(0, 96) + (attempt > 1 ? `${TRY_SEPARATOR}a${attempt}` : '');
}
/** The board task of retry n after failed merge checks (`.rN`), from the task id of the piece's try. */
export const retryTaskIdFor = (taskId, n) => `${taskId}${TRY_SEPARATOR}r${n}`.slice(0, 110);
/** The branch of a task's PR. */
export const branchFor = (branchPrefix, taskId) => `${branchPrefix}${taskId}`.slice(0, 120);

/**
 * The piece a branch builds (`<branchPrefix><taskPrefix><issue>[-gold | -<item>]`, after any `.aN` / `.rN` suffixes),
 * or null. A branch named before FACTORY#168 put its tries after a dash; such a suffix counts as a try only when
 * `known` (the piece keys this fleet and the others hold) has the piece without it and not with it.
 */
export function pieceOfBranch(branch, { branchPrefix, taskPrefix, known = null }) {
  const head = `${branchPrefix}${taskPrefix}`;
  if (typeof branch !== 'string' || !branch.startsWith(head)) return null;
  const match = /^(\d+)(?:([.-])(.+))?$/.exec(branch.slice(head.length));
  if (!match) return null;
  let rest = match[2] === '.' ? `.${match[3]}` : match[3] ?? '';
  const keyOf = r => (r === 'gold' ? verifyKey(match[1]) : r ? `${match[1]}:${r}` : match[1]);
  if (TRY_SUFFIX.test(rest)) {
    while (TRY_SUFFIX.test(rest)) rest = rest.replace(TRY_SUFFIX, '');
    return rest.includes(TRY_SEPARATOR) ? null : keyOf(rest);
  }
  if (rest.includes(TRY_SEPARATOR)) return null;
  if (known && !known.has(keyOf(rest))) {
    for (let r = rest; OLD_TRY_SUFFIX.test(r);) { r = r.replace(OLD_TRY_SUFFIX, ''); if (known.has(keyOf(r))) return keyOf(r); }
  }
  return keyOf(rest);
}
/** The pieces of branches whose names leave no doubt (no `-aN` / `-rN` at the end), to read the others' with. */
export function plainBranchKeys(branches, naming) {
  const head = `${naming.branchPrefix}${naming.taskPrefix}`;
  return new Set(branches.filter(b => typeof b === 'string' && !OLD_TRY_SUFFIX.test(b.slice(head.length)))
    .map(b => pieceOfBranch(b, { ...naming, known: null })).filter(Boolean));
}

/** Whether this fleet owns issue n. Without a shard every issue is its own. */
export const ownsIssue = (shard, n) => !shard || n % shard.of === shard.index;

/** What this fleet publishes for the others: every piece it holds, that is, everything but what it let go. */
export const claimsOf = tasks => Object.fromEntries(Object.values(tasks).filter(t => !RELEASED.includes(t.status)).map(t => [t.key, t.status]));

/**
 * Whether another fleet's claim on a key keeps this fleet from taking it.
 * - A build piece another fleet holds in any way (building, held, finished) is never built a second time.
 * - A gold check another fleet runs, waits on, or passed blocks a second one. A gold check whose own fix merged
 *   (or that found the issue already met in a way that still needs its check) is finished business: the issue needs
 *   a new gold check, and the issue's owner may run it (FACTORY#136, the velita#581 case).
 */
export function peerBlocks(key, peerStatus) {
  if (!peerStatus || RELEASED.includes(peerStatus)) return false;
  if (isVerifyKey(key)) return !['merged', 'already-fixed'].includes(peerStatus);
  return true;
}

/**
 * An issue's records as this fleet sees them: its own, with another fleet's status where that fleet holds a piece this
 * fleet let go or never had. So the issue's owner sees pieces the other fleet finished and gold-checks them.
 */
export function issueRecords(issue, tasks, peers = new Map()) {
  const own = Object.values(tasks).filter(t => t.issue === issue);
  const view = own.map(t => peers.has(t.key) && RELEASED.includes(t.status) && !RELEASED.includes(peers.get(t.key))
    ? { ...t, status: peers.get(t.key), team: null, peer: true } : t);
  for (const [key, status] of peers) if (issueOfKey(key) === issue && !own.some(t => t.key === key)) view.push({ key, issue, status, team: null, peer: true });
  return view;
}

/** Labelling an ended piece again means "take it again": it was seen without the label (or closed) since it ended. */
export const relabelled = record => Boolean(record?.unlabelledAt) && ENDED.includes(record.status);

/** Whether a build piece goes on the queue, given its own record. With the gold check on, built work is not built again. */
export function buildTakenAgain(record, { verify }) {
  if (!record) return true;
  if (RELEASED.includes(record.status)) return true;
  if (!relabelled(record)) return false;
  return !(verify && ['merged', 'already-fixed', 'verified'].includes(record.status));
}

/**
 * Whether an issue needs its gold check now: every build piece ended, something was merged or found already met, and
 * no gold check has passed since. A held or handed-back build piece waits for its person first. A gold check whose fix
 * merged runs again; so does an ended one after the issue was labelled again (FACTORY#136, the velita#218 case).
 */
export function needsVerify(records, verifyRecord, { verify }) {
  if (!verify || !records.length) return false;
  if (records.some(r => !DONE.includes(r.status))) return false;
  if (!records.some(r => ['merged', 'already-fixed'].includes(r.status))) return false;
  if (!verifyRecord) return true;
  if (RELEASED.includes(verifyRecord.status) || ['merged', 'already-fixed'].includes(verifyRecord.status)) return true;
  return relabelled(verifyRecord);
}

/** Every open PR but the oldest of its piece. */
export function duplicatePrs(open) {
  const oldest = new Map();
  for (const pr of open) if (!oldest.has(pr.key) || pr.number < oldest.get(pr.key)) oldest.set(pr.key, pr.number);
  return open.filter(pr => pr.number !== oldest.get(pr.key)).map(pr => ({ ...pr, keep: oldest.get(pr.key) }));
}

/**
 * This fleet's pieces that would end in a second PR, with the reason: one being built while a PR of another try is
 * open, or while another fleet holds it (when both fleets build it, the issue's owner keeps it); and one whose own PR
 * was closed as a duplicate of an open one.
 */
export function coveredPieces(tasks, open, peers, { shard } = {}) {
  const covered = [];
  for (const task of Object.values(tasks)) {
    const other = open.find(pr => pr.key === task.key && pr.number !== task.pr);
    const peer = peers.get(task.key);
    const building = ['assigned', 'working', 'review', 'pr'].includes(task.status);
    if (building && other) covered.push({ task, why: `PR #${other.number} already builds this piece` });
    else if (building && peerBlocks(task.key, peer) && !(ACTIVE.includes(peer) && ownsIssue(shard, task.issue))) covered.push({ task, why: `another fleet holds this piece (${peer})` });
    else if (['ci', 'held'].includes(task.status) && task.pr && other && !open.some(pr => pr.number === task.pr)) covered.push({ task, why: `its PR #${task.pr} was closed as a duplicate of #${other.number}` });
  }
  return covered;
}

/** Whether an issue's pieces all ended in a state that takes it off the list (with the gold check, only a final one). */
export function issueFinished(records, { verify }) {
  if (!records.length || records.some(t => !ENDED.includes(t.status) || RELEASED.includes(t.status) || t.unlabelledAt)) return false;
  return !verify || records.some(t => [...WAITING, 'verified'].includes(t.status));
}

/** Whether a piece whose every point is met on main closes its issue: nothing else open, and the gold check (or all gold). */
export function closesIssue(task, records) {
  const others = records.filter(t => t.key !== task.key);
  if (others.some(t => !ENDED.includes(t.status) || RELEASED.includes(t.status) || WAITING.includes(t.status))) return false;
  if (task.kind === 'verify') return true;
  return others.every(t => t.status === 'verified');
}

/** The teams a piece has failed with in this round, this one included. */
export const triedTeams = task => [...new Set([...(task.roundTeams ?? []), task.team])].filter(t => Number.isInteger(t));
/** While fewer than maxTeams teams tried a piece in this round, a fresh team takes it. */
export const goesToAnotherTeam = (task, maxTeams = 1) => triedTeams(task).length < maxTeams;

/**
 * The team with the fewest pieces in hand that has room, skipping the ones the piece should avoid (unless every team
 * is to be avoided). Teams take turns, so every team gets work.
 */
export function nextTeam(tasks, teams, perTeam, avoid = []) {
  const skip = new Set(teams.every(team => avoid.includes(team)) ? [] : avoid);
  let best = null;
  for (const team of teams) {
    if (skip.has(team)) continue;
    const active = Object.values(tasks).filter(t => t.team === team && HOLDS_TEAM.includes(t.status)).length;
    if (active < perTeam && (best === null || active < best.active)) best = { team, active };
  }
  return best?.team ?? null;
}

/** The builder of a team with the fewest open pieces. */
export function pickBuilder(tasks, builders) {
  let best = null;
  for (const id of builders) {
    const open = Object.values(tasks).filter(t => t.assignee === id && HOLDS_TEAM.includes(t.status)).length;
    if (best === null || open < best.open) best = { id, open };
  }
  return best?.id ?? null;
}

/** What the board's status means for the piece. */
export function pieceStatusOf(boardStatus) {
  if (ACCEPTED.includes(boardStatus)) return 'pr';
  if (['review', 'verification'].includes(boardStatus)) return 'review';
  if (boardStatus === 'ready') return 'assigned';
  return 'working';
}

/** A piece the board took back (released to the supervisor) or whose part plan is stuck: the reason, or null. */
export function boardStuck(t) {
  if (!t) return null;
  if (t.status === 'cancelled') return 'its task was taken back on the board';
  const last = t.releases?.at(-1);
  if ((t.paused || t.status === 'paused') && last?.to === 'supervisor') return `the board took it back: ${last.reason ?? last.rule ?? 'a limit was reached'}`;
  const plan = t.parts?.status ?? t.parts?.state?.status;
  if (plan === 'blocked') return `its parts are stuck: ${t.parts.reason ?? t.parts.state?.reason ?? 'a part failed every try'}`;
  return null;
}

/** Hand-in files a team gives the reviewer, which never reach a pull request. */
export const DEFAULT_HAND_IN = Object.freeze(['SWARM\\.patch', 'SWARM_NOTE\\.md', 'SWARM_VERIFY[^/]*\\.md']);
export function handInMatcher(names = DEFAULT_HAND_IN) {
  const pattern = new RegExp(`(^|/)(${names.join('|')})$`);
  return path => pattern.test(String(path).replace(/^\.\//, ''));
}
/**
 * Paths whose PRs wait for a person unless an app sets its own list (FACTORY#168): a change to a GitHub Actions
 * workflow can switch off the very CI that would check it.
 */
export const DEFAULT_HELD_PATHS = Object.freeze(['^\\.github/workflows/']);
/** A changed file that counts as a test. */
export const DEFAULT_TEST_PATTERN = /(^|\/)(tests?|__tests__)\/|\.test\.[cm]?[tj]sx?$|\.spec\.[cm]?[tj]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
export function matchesAny(patterns, path) { return (patterns ?? []).some(p => (p instanceof RegExp ? p : new RegExp(p, 'i')).test(path)); }

/** Changed lines from `git diff --numstat` output. */
export const numstatLines = text => String(text).split('\n').filter(Boolean)
  .reduce((sum, line) => sum + (Number(line.split('\t')[0]) || 0) + (Number(line.split('\t')[1]) || 0), 0);
