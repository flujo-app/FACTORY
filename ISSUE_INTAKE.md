# Issue intake: GitHub issues as fleet work

`flujo-factory/issue-intake` points a FACTORY fleet at a GitHub repository and a label. It
turns labelled issues into work on the fleet's team board and every accepted piece of work into
exactly one pull request. An app gives its repository, label, CI steps, held paths and texts;
it no longer needs a conductor of its own for this.

## What it does, each round

1. **One pull request per piece.** It reads the repository's open pull requests and maps each
   branch back to its piece. A second open PR for a piece is closed (the oldest stays), and a
   piece that already has an open PR is never handed out again.
2. **Issues become pieces.** Every open issue with the label is a piece. A review issue with a
   checklist (`- [ ] **high** · Summary (`item-id`)`) gives one piece per open item.
3. **Teams take turns.** Each piece goes to the team with the least work in hand (a team is one
   machine: its lead, builders and reviewer). A fleet that grows gets more teams at once. With
   `direct`, a small piece goes straight to a builder; a big issue goes to its lead, who splits
   it with `factory_plan_parts` when `parts` is on. FACTORY's own limits
   (`maxTaskMinutes`, `maxIdleTurns`) and part settings travel with the task.
4. **An accepted hand-in becomes a pull request.** The team hands in `SWARM.patch` (the change)
   and `SWARM_VERIFY.md` (every point of the issue, where it is met and how it was checked).
   The patch is applied to current `main`, and the hand-in files (`SWARM.patch`,
   `SWARM_NOTE.md`, `SWARM_VERIFY*.md`) are taken out before the commit, so they never reach the
   repository. A change without tests, or larger than `maxChangedLines`, goes back to its team.
   A hand-in that changes nothing means "already met on main".
5. **CI decides.** The app's own CI steps run (the `ci` adapter, if given), then GitHub's
   checks. Green: the PR merges. Red: the team gets the failure and tries once more on a fresh
   branch (`-r2`); after `maxCiFailures` the piece goes to a fresh team.
6. **Held paths wait for a person.** A change to a held path (workflows, deploy settings,
   payments, as the app lists them) still runs CI, then stays open as a draft with the hold
   label. When a person merges it, the intake counts it as merged and the gold check follows.
7. **Gold checks.** With `verify` on, once an issue's pieces are merged (or found already met),
   a team that did **not** build it checks every point on current `main`. Its reviewer accepts
   that evidence, and the issue closes with the gold label. A fix made during the gold check
   merges first and is checked again.
8. **Fresh teams after failures.** A piece its reviewer rejected `maxRejections` times, that
   failed its merge checks, or that the board took back (a limit) goes to another team, up to
   `maxTeams` teams. Then it waits for the final review (the hold label).
9. **Labels mean "take it".** An issue whose pieces all ended loses the label. Putting it back
   always means "take it again": a handed-back piece or a handed-back gold check gets a fresh
   team, with `maxTeams` counting from zero again. Taking the label off (or closing the issue)
   while a piece is built stops it and pauses its board task.
10. **A person can step in.** `cancelTask(taskId, { by })` stops a piece (its board task is paused, an
   open PR of it closes) and leaves it waiting for a person, like a handed-back piece.
   `retryTask(taskId, { freshTeam, by })` sends a piece round again as a new try (`-aN`), with the
   label put back; with `freshTeam` the teams that tried it are avoided. The fleet operator's
   `cancel-task` and `retry-task` requests call these ([FLEET_OPERATOR.md](FLEET_OPERATOR.md)).

The intake keeps its own records in one JSON file and starts where it stopped after a restart.

## Several fleets on one repository

One growing fleet is the normal case. When several fleets share a repository, give each a
`shard` (`{ of: 2, index: 0 }` takes even issue numbers) and shared `claims`:

- Every fleet publishes every piece it holds (anything it has not let go), and reads the others'.
- A piece another fleet holds in any way (building, held, merged, already met, gold) is never
  built again. If two fleets build the same piece, the issue's owner keeps it.
- A gold check another fleet runs or passed is not run twice. A gold check whose own fix merged
  is finished business: the issue's owner runs the next gold check.
- The issue's owner sees what the other fleet finished and gold-checks it.

`fileClaims` shares claims through files (one per fleet, ignored once older than 15 minutes, so a
stopped fleet blocks nothing). Anything with `publish()` and `read()` works.

## Using it

```js
import { createIssueIntake, githubCli, fleetBoard, gitWorkspace, fileStateStore } from 'flujo-factory/issue-intake';
import { FactoryCloudLiteFleet } from 'flujo-factory';

const fleet = new FactoryCloudLiteFleet({ directory: '/data/fleet', ... });
const intake = createIssueIntake({
  github: githubCli({ repo: 'owner/app' }),            // uses the gh command and its login
  board: fleetBoard(fleet),
  workspace: gitWorkspace({ clone: '/data/repos/app', workRoot: '/data/intake-work' }),
  store: fileStateStore('/data/intake/state.json'),
  label: 'swarm', taskPrefix: 'app-', branchPrefix: 'swarm/',
  verify: true, maxTeams: 3, direct: true, bigIssueChars: 6000, parts: true,
  maxTaskMinutes: 240, maxIdleTurns: 40,
  heldPaths: ['^\\.github/', '(^|/)fly\\.toml$', 'payment'],
  texts: { app: 'App', finalReview: "the owner's final review", checks: '- Run `npm test` in the part you changed.' },
  ci: { start: async change => ..., poll: async (handle) => ({ status: 'passed' }) }, // optional
});

setInterval(async () => {
  const observation = await fleet.observe().catch(() => null);  // null while the machines are stopped
  const { queue, events } = await intake.tick({ observation });
}, 60000);
```

Without an observation (the machines are stopped) a round still closes duplicate PRs, tidies
labels and returns the queue, so the app can decide to start the machines.

### Settings

| Setting | Default | What it does |
|---|---|---|
| `label` | (required) | The label that hands an issue to the fleet. |
| `taskPrefix` | (required) | Board task ids start with it (`app-5`, `app-5-gold`, `app-101-item-a2`). |
| `branchPrefix` | `factory/` | PR branches are `<branchPrefix><taskId>`. |
| `base` | `main` | The branch PRs go into. |
| `holdLabel`, `goldLabel` | `final-review`, `gold` | Labels for "waits for a person" and "closed as gold". |
| `excludeIssues` | `[]` | Issues the fleet never takes (a tracking issue, the lead's own). |
| `verify` | `false` | Gold checks before an issue closes. |
| `maxTeams` | `1` | Teams that may try a piece before it waits for the final review. |
| `maxRejections`, `maxCiFailures` | `2`, `2` | When a piece goes to a fresh team. |
| `direct` | `false` | Small pieces go straight to a builder. |
| `bigIssueChars`, `parts` | `0`, `false` | A longer issue goes to its lead; with `parts` it is split with `factory_plan_parts`. |
| `maxTaskMinutes`, `maxIdleTurns`, `partDefaults` | off | FACTORY's own limits, passed on to the board. |
| `heldPaths` | `[]` | Paths (regular expressions) whose PRs wait for a person. |
| `requireTests` | test files | A PR must change at least one file that matches; `null` turns it off. |
| `maxChangedLines` | `800` | Larger changes go back to the team. |
| `tasksPerTeam` | `4` | Pieces a team holds at once. |
| `shard`, `claims` | none | Several fleets on one repository. |
| `priority` or `order` | by issue number | Issues listed in `priority` go first; `order(queue)` replaces the order. Under the fleet operator, its `set-priority` list goes before both. |
| `texts` | plain defaults | `app`, `finalReview`, `checks`, `held`, `rules` and the rest of the brief. |

### What stays with the app

Money and machines (when to start and stop the fleet), nudging quiet agents, any live feed and
any tracking issue are the app's own: the intake only hands out work and turns it into pull
requests. `intake.records` and `tick()`'s `events` give the app what it needs to show.
