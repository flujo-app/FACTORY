/// <reference types="node" />
export type PieceStatus = 'assigned' | 'working' | 'review' | 'pr' | 'ci' | 'dropped' | 'requeued' | 'held' | 'handed-back' | 'merged' | 'already-fixed' | 'verified';
export const ACTIVE: readonly PieceStatus[];
export const RELEASED: readonly PieceStatus[];
export const WAITING: readonly PieceStatus[];
export const DONE: readonly PieceStatus[];
export const ENDED: readonly PieceStatus[];
export const STATUSES: readonly PieceStatus[];
export const CHECKLIST_ITEM: RegExp;
export const DEFAULT_HAND_IN: readonly string[];
export const DEFAULT_TEST_PATTERN: RegExp;
/** The default `heldPaths`: GitHub Actions workflow files. */
export const DEFAULT_HELD_PATHS: readonly string[];
/** What separates a try (`.a2`, `.r2`) from the piece's name in a task id or branch. */
export const TRY_SEPARATOR: '.';

export interface Issue { number: number; title: string; body?: string; url?: string | null }
export interface Piece { key: string; kind?: 'build' | 'verify'; issue: number; title: string; body: string; url: string | null; item: string | null; severity: string | null; summary: string; attempt?: number; roundTeams?: number[]; avoid?: number[] }
/** One piece's record in the intake's state. */
export interface PieceRecord {
  key: string; kind: 'build' | 'verify'; issue: number; item: string | null; summary: string;
  /** Both null while no team has it (its board task id was already used). */
  team: number | null; assignee: string | null;
  taskId: string; baseTaskId: string; status: PieceStatus; attempt: number; rejections: number; ciFailures: number;
  roundTeams: number[]; avoid: number[]; unlabelledAt: string | null; pr?: number | null; prUrl?: string | null; sha?: string | null;
  branch?: string | null; hold?: string[] | null; evidence?: string; note?: string; [key: string]: unknown;
}
export interface OpenPr { number: number; branch: string; key: string }

export interface GitHub {
  listIssues(query: { label: string; limit: number }): Promise<Issue[]>;
  viewIssue(number: number): Promise<{ state: 'OPEN' | 'CLOSED'; labels: string[] }>;
  /** The open PRs from branches of this repository. Leave out the ones from forks: anyone can name a fork's branch. */
  listOpenPrs(): Promise<{ number: number; branch: string; url?: string | null }[]>;
  viewPr(number: number): Promise<{ state: 'OPEN' | 'CLOSED' | 'MERGED'; mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; head: string }>;
  createPr(input: { branch: string; base: string; title: string; body: string; labels?: string[]; draft?: boolean }): Promise<{ number: number; url: string }>;
  mergePr(number: number, sha: string): Promise<unknown>;
  closePr(number: number, comment?: string): Promise<unknown>;
  comment(number: number, body: string): Promise<unknown>;
  labels(number: number, change: { add?: string[]; remove?: string[] }): Promise<unknown>;
  closeIssue(number: number, comment?: string): Promise<unknown>;
  setStatus(sha: string, state: 'pending' | 'success' | 'failure', description: string): Promise<unknown>;
  /** `wait`: not finished, or not fully known; never `ok` then. `openedAt` and `minWaitMs` give checks time to register. */
  checks(sha: string, options?: { openedAt?: string | null; now?: number; minWaitMs?: number }): Promise<{ ok: boolean; wait?: boolean; reason?: string }>;
}
/** An error that carries `status` 400, 404, 409 or 422 is the board's refusal of that one call; any other means it cannot be reached. */
export interface Board {
  assign(args: Record<string, unknown>): Promise<unknown>;
  pause(taskId: string): Promise<unknown>;
  rejections(taskId: string): Promise<number>;
  candidateFiles(candidateId: string): Promise<{ path: string; [key: string]: unknown }[]>;
  readFile(candidateId: string, path: string): Promise<string>;
  /** The same file as it is; used for the patch when it is there, so files that are not UTF-8 stay whole. */
  readBytes?(candidateId: string, path: string): Promise<Buffer>;
  message(agent: string, message: { id: string; text: string }): Promise<unknown>;
}
export interface StagedChange { status: 'ok'; changed: string[]; lines: number; commit(title: string, message: string): Promise<string>; discard(): Promise<void> }
export interface Workspace { stage(input: { branch: string; patch: string; patchBytes?: Buffer; isHandIn: (path: string) => boolean }): Promise<StagedChange | { status: 'conflict'; detail: string }> }
/** The app's own CI steps. start() returns a handle (JSON) or null when no machine can run it now. */
export interface Ci {
  start(change: { key: string; issue: number; pr: number; branch: string; sha: string; changed: string[] }): Promise<({ what?: string; [key: string]: unknown }) | null>;
  poll(handle: Record<string, unknown>, record: PieceRecord): Promise<{ status: 'running' | 'passed' | 'failed'; summary?: string }>;
  /** Stops a run that took longer than ciTimeoutMinutes, before a new one starts. */
  cancel?(handle: Record<string, unknown>, record: PieceRecord): unknown;
}
export interface Claims { publish(claims: Record<string, PieceStatus>): void | Promise<void>; read(): Map<string, PieceStatus> | Promise<Map<string, PieceStatus>> }
export interface StateStore { read(): IntakeState | null; write(state: IntakeState): void }
export interface IntakeState { tasks: Record<string, PieceRecord>; archive: PieceRecord[]; events: { at: string; text: string }[]; [key: string]: unknown }
export interface Team { id: number; lead: string; builders: string[] }

export interface IntakeTexts { app?: string; finalReview?: string; checks?: string; held?: string; rules?: string | string[]; handIn?: string; child?: string; verifyFile?: string }
export interface IntakeOptions {
  github: GitHub; board: Board; workspace: Workspace; ci?: Ci | null; claims?: Claims; store?: StateStore;
  /** The label that hands an issue to the fleet. */
  label: string;
  /** Board task ids start with it, e.g. "velita-". */
  taskPrefix: string;
  branchPrefix?: string; base?: string; holdLabel?: string; goldLabel?: string; excludeIssues?: number[];
  /** Several fleets on one repository: this fleet owns issue n when n % of === index. */
  shard?: { of: number; index: number } | null;
  verify?: boolean; direct?: boolean; maxTeams?: number; maxRejections?: number; maxCiFailures?: number; maxChangedLines?: number;
  requireTests?: RegExp | null; heldPaths?: (string | RegExp)[]; handInFiles?: string[]; tasksPerTeam?: number; issueLimit?: number;
  bigIssueChars?: number; parts?: boolean; partDefaults?: Record<string, unknown> | null; maxTaskMinutes?: number; maxIdleTurns?: number;
  priority?: number[]; order?: (queue: Piece[]) => Piece[];
  /** The app's CI starts again after this long (90); GitHub's checks that take longer are reported to a person, once. */
  ciTimeoutMinutes?: number;
  /** How long a new PR without any check waits for one to appear (30). */
  ciGraceSeconds?: number; heldCheckMinutes?: number; itemPattern?: RegExp;
  texts?: IntakeTexts; teams?: (observation: unknown) => Team[]; log?: (line: string) => void; now?: () => number;
}
export const INTAKE_DEFAULTS: Readonly<Partial<IntakeOptions>>;
export function teamsOf(observation: unknown): Team[];
export class IssueIntake {
  constructor(options: IntakeOptions);
  /**
   * One round; pass the board's observation when its machines run. `queueKnown` is false when GitHub or the other
   * fleets' claims could not be read (`problems` says why): an empty queue then does not mean there is no work.
   */
  tick(input?: { observation?: unknown }): Promise<{ skipped?: true; queueKnown?: boolean; problems?: string[]; queue?: { key: string; issue: number; item: string | null; kind: 'build' | 'verify'; summary: string }[]; events?: string[] }>;
  load(): IntakeState;
  claimsNow(): Record<string, PieceStatus>;
  /** The piece behind a board task id (any try of it) or a piece key. */
  pieceOf(taskId: string): PieceRecord | null;
  /**
   * A person stops a piece, or sends it round again as a new try. Both return what happened in plain words. An error
   * with `busy: true` means nothing changed yet (a round runs, or its PR could not be closed): call again later.
   */
  cancelTask(taskId: string, options?: { by?: string | null }): Promise<string>;
  retryTask(taskId: string, options?: { freshTeam?: boolean; by?: string | null }): Promise<string>;
  /** The machine of a team stopped for good: its open pieces go back on the queue. Returns their board tasks. */
  releaseTeam(team: number, why: string): string[];
  readonly records: Record<string, PieceRecord>;
}
export function createIssueIntake(options: IntakeOptions): IssueIntake;
export function forgetPr(record: PieceRecord): Partial<PieceRecord>;

export function githubCli(options: { repo: string; run?: (args: string[], options?: { input?: string }) => Promise<string>; adminMerge?: boolean; statusContext?: string; ciWorkflows?: string[] | null }): GitHub;
export function fleetBoard(fleet: { request(path: string, body?: unknown): Promise<any>; command(agent: string, command: Record<string, unknown>): Promise<unknown> }): Board;
export function gitWorkspace(options: { clone: string; workRoot: string; remote?: string; base?: string; run?: (cwd: string, args: string[], options?: Record<string, unknown>) => Promise<string> }): Workspace;
export function fileClaims(options: { file?: string; peerFiles?: string[]; maxAgeMs?: number; now?: () => number }): Claims;
export function noClaims(): Claims;
export function fileStateStore(file: string): StateStore;
export function memoryStateStore(initial?: IntakeState | null): StateStore;
export function runCommand(command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string }): Promise<string>;

export const DEFAULT_TEXTS: Readonly<Required<IntakeTexts>>;
export function textsWith(overrides?: IntakeTexts): Required<IntakeTexts> & { rules: string[] };
export function problemText(texts: Required<IntakeTexts>, piece: Piece, context: { taskId: string; branch: string; team: number; lead: string; assignee: string; big: boolean; parts: boolean }): string;
export function itemDetails(body: string, item: string | null): string;
export const comments: Record<string, (...args: any[]) => string>;

export function verifyKey(issue: number | string): string;
export function issueOfKey(key: string): number;
export function issuePieces(issue: Issue, options?: { itemPattern?: RegExp }): { keys: string[]; open: Piece[] };
export function taskIdFor(prefix: string, piece: { issue: number; kind?: string; item?: string | null; attempt?: number }): string;
export function retryTaskIdFor(taskId: string, n: number): string;
export function branchFor(branchPrefix: string, taskId: string): string;
/** `known`: piece keys held by this fleet and the others, to read branches named before FACTORY#168 (`-a2`, `-r2`). */
export function pieceOfBranch(branch: string | undefined | null, naming: { branchPrefix: string; taskPrefix: string; known?: Set<string> | Map<string, unknown> | null }): string | null;
export function plainBranchKeys(branches: string[], naming: { branchPrefix: string; taskPrefix: string }): Set<string>;
export function ownsIssue(shard: { of: number; index: number } | null | undefined, issue: number): boolean;
export function claimsOf(tasks: Record<string, PieceRecord>): Record<string, PieceStatus>;
export function peerBlocks(key: string, peerStatus: PieceStatus | undefined): boolean;
export function issueRecords(issue: number, tasks: Record<string, PieceRecord>, peers?: Map<string, PieceStatus>): (Partial<PieceRecord> & { key: string; status: PieceStatus })[];
export function relabelled(record: Partial<PieceRecord> | undefined): boolean;
export function buildTakenAgain(record: Partial<PieceRecord> | undefined, options: { verify?: boolean }): boolean;
export function needsVerify(records: { status: PieceStatus }[], verifyRecord: Partial<PieceRecord> | undefined, options: { verify?: boolean }): boolean;
export function duplicatePrs(open: { number: number; key: string }[]): { number: number; key: string; keep: number }[];
export function coveredPieces(tasks: Record<string, PieceRecord>, open: { number: number; key: string }[], peers: Map<string, PieceStatus>, options?: { shard?: { of: number; index: number } | null }): { task: PieceRecord; why: string }[];
export function issueFinished(records: Partial<PieceRecord>[], options: { verify?: boolean }): boolean;
export function closesIssue(record: Partial<PieceRecord>, records: Partial<PieceRecord>[]): boolean;
export function triedTeams(record: Partial<PieceRecord>): number[];
export function goesToAnotherTeam(record: Partial<PieceRecord>, maxTeams?: number): boolean;
export function nextTeam(tasks: Record<string, Partial<PieceRecord>>, teams: number[], perTeam: number, avoid?: number[]): number | null;
export function pickBuilder(tasks: Record<string, Partial<PieceRecord>>, builders: string[]): string | null;
export function pieceStatusOf(boardStatus: string): PieceStatus;
export function boardStuck(boardTask: unknown): string | null;
export function handInMatcher(names?: readonly string[]): (path: string) => boolean;
