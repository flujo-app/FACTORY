// flujo-factory/issue-intake: point a fleet at a GitHub repository and a label (flujo-app/FACTORY#136). Labelled issues
// (and each open checklist item of a review issue) become pieces on the fleet's team board; an accepted hand-in
// becomes exactly one pull request; CI decides whether it merges or waits for a person; a team that did not build an
// issue gold-checks it before it closes; a piece that failed goes to a fresh team. Several fleets on one repository
// share claims, so no piece is built twice. ISSUE_INTAKE.md explains it in full.
export { createIssueIntake, IssueIntake, INTAKE_DEFAULTS, teamsOf, forgetPr } from './intake.mjs';
export { githubCli, fleetBoard, gitWorkspace, fileClaims, noClaims, fileStateStore, memoryStateStore, runCommand } from './adapters.mjs';
export { DEFAULT_TEXTS, textsWith, problemText, itemDetails, comments } from './texts.mjs';
export {
  ACTIVE, RELEASED, WAITING, DONE, ENDED, STATUSES, CHECKLIST_ITEM, DEFAULT_HAND_IN, DEFAULT_TEST_PATTERN, verifyKey, issueOfKey,
  issuePieces, taskIdFor, retryTaskIdFor, TRY_SEPARATOR, DEFAULT_HELD_PATHS, branchFor, pieceOfBranch, plainBranchKeys, ownsIssue, claimsOf, peerBlocks, issueRecords, relabelled, buildTakenAgain,
  needsVerify, duplicatePrs, coveredPieces, issueFinished, closesIssue, triedTeams, goesToAnotherTeam, nextTeam, pickBuilder,
  pieceStatusOf, boardStuck, handInMatcher,
} from './rules.mjs';
