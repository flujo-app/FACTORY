// What issue intake tells the teams and writes on GitHub. Every text is plain words, and an app may replace any of them
// (`texts` in createIssueIntake): `app` names the project, `checks` says how to run its checks, `held` which changes
// wait for a person, `finalReview` who that person is, and `rules` adds the app's own lines to every brief.

export const DEFAULT_TEXTS = Object.freeze({
  app: 'the project',
  finalReview: 'the final review',
  checks: '- Run the checks of every part you changed, the same ones its CI runs.',
  held: '- Change CI workflows, deploy settings, payment code or secrets only when the issue truly needs it: such a pull request runs CI and then waits unmerged for the final review. Never write a secret into any file.',
  rules: [],
  handIn: '- SWARM.patch, SWARM_VERIFY.md and SWARM_NOTE.md are hand-in files: hand them in, never commit them. They are left out of the pull request.',
  child: '- A child task you give a builder with factory_assign must use verificationPolicy {mode: "review-only", reason: "The reviewer judges it; CI runs on the pull request."} and no gates.',
  verifyFile: 'SWARM_VERIFY.md: one line per point of the issue (its "done when", acceptance or checklist): the point, where it is met on main (file:line, test name, PR or commit) and how you checked it. Name every point you could not check for real, so the final review checks it.',
});

/** The texts in force: the defaults with the app's own on top. */
export function textsWith(overrides = {}) {
  const texts = { ...DEFAULT_TEXTS, ...overrides };
  texts.rules = Array.isArray(texts.rules) ? texts.rules : [texts.rules].filter(Boolean);
  return texts;
}

const what = piece => piece.item ? `\`${piece.item}\`` : piece.kind === 'verify' ? 'The gold check of this issue' : 'This issue';

/** The details of one checklist item: from its bold title in the `<details>` block to the next item's title. */
export function itemDetails(body, item) {
  if (!item) return body;
  const start = body.indexOf(`(\`${item}\`)`);
  const detailsStart = body.indexOf('<details>');
  if (start < 0 || detailsStart < 0) return '';
  const title = body.slice(0, start).split('\n').at(-1).replace(/^- \[[ x]\] \*\*\w+\*\* · /, '').trim();
  const at = body.indexOf(`**${title}**`, detailsStart);
  if (at < 0) return '';
  const next = body.slice(at + title.length + 4).search(/\n\*\*[^*\n]+\*\*\n/);
  return (next < 0 ? body.slice(at) : body.slice(at, at + title.length + 4 + next)).slice(0, 6000);
}

/** The problem text a team gets for a piece. ctx: { taskId, branch, team, lead, assignee, big, parts }. */
export function problemText(texts, piece, ctx) {
  const head = [
    `${piece.kind === 'verify' ? 'Gold check of ' : ''}${texts.app} issue #${piece.issue}${piece.item ? `, checklist item \`${piece.item}\`` : ''}: ${piece.item ? piece.summary : piece.title}`,
    ...(piece.url ? [`Issue: ${piece.url}`] : []), '',
    piece.item ? itemDetails(piece.body, piece.item) || piece.summary : String(piece.body ?? '').slice(0, 8000), ''];
  const split = ctx.big && ctx.parts
    ? ` This issue has many points: split it with factory_plan_parts {parentTask: "${ctx.taskId}", parts: [...]}, one part per point, each with its own acceptance and a test, and the parts it needs first. The board gives the parts to your builders in order and wakes you to combine them; then hand in one SWARM.patch and one SWARM_VERIFY.md that cover every point.`
    : ctx.big ? ' This issue has many points: split it into child tasks of two or three points each, one builder per child task (factory_assign with parentTask), and hand in once every point is covered.' : '';
  const who = ctx.assignee && ctx.assignee !== ctx.lead
    ? `- You (${ctx.assignee}) build this piece yourself, start to finish, and hand it in; your team's reviewer reviews it. Ask your lead ${ctx.lead} with factory_message only when you are blocked.`
    : `- ${ctx.lead} leads this piece: split it only if it really has independent parts; a small piece goes whole to one builder. The lead combines the builders' accepted SWARM.patch files in its own worktree (\`git apply\`), runs the checks again, and hands in one SWARM.patch (and one SWARM_VERIFY.md) for the whole piece.${split}`;
  if (piece.kind === 'verify') return [...head,
    'Other teams built this issue; your team did not. Check it with fresh eyes: it closes only on your evidence.',
    'How to work:',
    '- `git fetch origin main`, then work on current origin/main.',
    '- List every point the issue asks for and check each one on main: read the code, run the tests, and add a test for a point that has none. For a point a person sees, look at it for real where you can without secrets or paid services, and say what you saw.',
    texts.checks,
    `- If every point is met: change nothing and hand in only ${texts.verifyFile}`,
    `- If anything is missing or broken: fix it on \`git checkout -B ${ctx.branch} origin/main\`, with tests that fail before and pass after, commit, write \`git diff --binary origin/main HEAD > SWARM.patch\`, and hand in SWARM.patch, every changed file and ${texts.verifyFile} A fix is checked again after it merges.`,
    texts.handIn, texts.held, texts.child, ...texts.rules, who,
  ].join('\n');
  return [...head,
    'How to work:',
    `- First list every point the ${piece.item ? 'item' : 'issue'} asks for and check each one on current main (\`git fetch origin main\`, then read the code and its tests).`,
    `- If every point is already met on main: change nothing and hand in only ${texts.verifyFile}`,
    `- Otherwise start from current main: \`git fetch origin main && git checkout -B ${ctx.branch} origin/main\`. Build what is missing for this ${piece.item ? 'item' : 'issue'} only, completely (no placeholders, nothing faked), with tests that fail before and pass after.`,
    texts.checks, texts.held, texts.child, ...texts.rules,
    `- When it works: commit, then write the whole change as one patch: \`git diff --binary origin/main HEAD > SWARM.patch\`. Hand in SWARM.patch, every file you changed and ${texts.verifyFile} Say in the summary which tests you added and ran.`,
    texts.handIn, who,
  ].join('\n');
}

export const acceptanceText = piece => piece.kind === 'verify'
  ? 'SWARM_VERIFY.md lists every point of the issue with evidence on current main, and the reviewer checked each line; anything missing is fixed in SWARM.patch with tests that fail before and pass after it.'
  : 'Every point of this issue is met: either SWARM_VERIFY.md shows each one already on main with evidence, or SWARM.patch builds what was missing, for this issue only, with tests that fail before and pass after it and the part\'s own checks passing, plus SWARM_VERIFY.md for every point.';
export const checklistFor = piece => piece.kind === 'verify'
  ? ['Listed every point of the issue', 'Checked each point on current main', 'Tests for points that had none', 'Fixed what was missing, if anything', 'SWARM_VERIFY.md handed in']
  : ['Listed every point and checked it on current main', 'Built what was missing, this issue only', 'Tests added', 'Part checks pass', 'SWARM.patch and SWARM_VERIFY.md handed in'];
export const PART_HOW = '- You build one part of a larger issue: only its point, completely (no placeholders, nothing faked), on `git checkout -B <branch> origin/main` after `git fetch origin main`, with a test that fails before and passes after. Commit, write `git diff --binary origin/main HEAD > SWARM.patch`, and hand in SWARM.patch, every changed file and a SWARM_VERIFY.md line for the point (where it is met and how you checked).';

/** GitHub comments, all in one place so an app can read what its repository will see. */
export const comments = {
  duplicate: (keep, issue) => `Duplicate of #${keep}: both build the same piece of #${issue}. Issue intake keeps one pull request per piece, so #${keep} stays.`,
  alreadyFixed: (piece, note) => `The fleet checked${piece.item ? ` \`${piece.item}\`` : ' this issue'} on current main and its reviewer agreed it is already met:\n\n${note}`,
  prBody: (task, review, changed, lines, hold, evidence, texts) => [
    `${task.item ? `Checklist item \`${task.item}\` of` : 'Refs'} #${task.issue}.`, '',
    `Built by a FACTORY fleet (task \`${task.taskId}\`, team ${task.team}).`,
    `**Reviewer (${review.reviewer ?? review.by ?? `team ${task.team}`}) accepted it:** ${String(review.rationale ?? '').slice(0, 1500)}`, '',
    `Files: ${changed.map(p => `\`${p}\``).join(', ')} (${lines} changed lines).`, '',
    hold ? `**Held for ${texts.finalReview}:** it changes ${hold.map(p => `\`${p}\``).join(', ')}. CI runs; issue intake never merges it.`
      : 'It merges only when CI is green.',
    ...(evidence ? ['', '<details><summary>Every point of the issue, as the team checked it (SWARM_VERIFY.md)</summary>', '', evidence.slice(0, 8000), '', '</details>'] : []),
  ].join('\n'),
  ciFailed: summary => `CI failed:\n\n\`\`\`\n${summary}\n\`\`\``,
  ciSilent: (task, minutes, reason) => `${what(task)}: GitHub's checks on #${task.pr} have not finished for ${minutes} minutes${reason ? ` (${reason})` : ''}. A person should look at it: it merges by itself once they are green, and merging or closing it by hand settles it too.`,
  heldPr: hold => `CI is green. Held, unmerged: it changes ${hold.map(p => `\`${p}\``).join(', ')}.`,
  heldIssue: (task, hold, texts) => `${what(task)}: built in #${task.pr} (its reviewer accepted it, CI is green). It changes ${hold.join(', ')}, so it waits unmerged for ${texts.finalReview}.`,
  merged: (task, verify) => `${what(task)}: fixed by #${task.pr} (merged after its reviewer accepted it and CI was green). ${verify ? 'Next, a team that did not build it checks every point of the issue on main (the gold check) before it closes.' : 'It still needs its live check.'}`,
  anotherTeam: (task, why, tried, maxTeams) => `${what(task)}: ${why}\n\nA fresh team takes it now (try ${tried + 1} of ${maxTeams}).`,
  finalReview: (task, why, tried, texts) => `${what(task)}: ${tried} team(s) could not finish it. Last time: ${why}\n\nIt waits for ${texts.finalReview}.`,
  handedBack: (task, why) => `Handing ${task.item ? `\`${task.item}\`` : 'this issue'} back: ${why}`,
  cancelled: (task, who, label) => `${what(task)}: cancelled${who} from the fleet's controls (task \`${task.taskId}\`). It waits for a person; putting the \`${label}\` label back hands it over again.`,
  cancelledPr: (task, who) => `Closed: the piece (task \`${task.taskId}\`) was cancelled${who} from the fleet's controls.`,
  retried: (task, who, fresh) => `${what(task)}: sent round again${who} from the fleet's controls${fresh ? '; a team that has not tried it takes it' : ''}.`,
  retriedPr: (task, who) => `Closed: the piece (task \`${task.taskId}\`) was sent round again${who} from the fleet's controls; a new try opens its own pull request.`,
  evidence: (task, reviewer, evidence, rationale) => `${task.kind === 'verify' ? 'Gold check' : `The fleet checked ${task.item ? `\`${task.item}\`` : 'this issue'} point by point`} on current main (team ${task.team}, task \`${task.taskId}\`); its reviewer (${reviewer}) accepted the evidence:\n\n${evidence}\n\n**Reviewer:** ${String(rationale ?? '').slice(0, 1500)}`,
  gold: texts => `Closed as gold; ${texts.finalReview} checks it again.`,
};
