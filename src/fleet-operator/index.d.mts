/// <reference types="node" />
import type { IssueIntake } from '../issue-intake/index.mjs';

export interface OperatorSettings {
  /** Time between rounds (default 60000). */
  intervalMs?: number;
  /** How many times a machine is started again within restartWindowMinutes before it is reported as failing (default 3, 60). */
  maxRestarts?: number; restartWindowMinutes?: number;
  /** A job that stops is tried again after retryMinutes, at most maxAttempts times (default 5, 3). */
  retryMinutes?: number; maxAttempts?: number;
  /** A parked machine stops at the latest this long after it stopped taking work (default 120). */
  drainMinutes?: number;
  /** Passed to updatePlan and grow: how long one machine may take to run again, and how often it is checked. */
  timeoutMs?: number; pollMs?: number;
  feedLines?: number; staleLockMinutes?: number;
  /** The most machines a resize may ask for (default and highest value 100; autoscale.maxMachines must not be above it). */
  maxMachines?: number;
}
export interface OperatorKeys { providerKey?: string; deployKey?: string; githubToken?: string; mcpSecrets?: Record<string, string>; evidenceTokens?: Record<string, string> }
export interface OperatorAutoscaleOptions {
  /** Minimum active (non-parked) machines; m0 always stays (default 1). */
  minMachines?: number;
  /** Maximum active machines autoscale may grow or unpark to. */
  maxMachines: number;
  /** Active + queued tasks per machine (default 2). */
  tasksPerMachine?: number;
  /** Target fill ratio (0..1, default 1). */
  targetFill?: number;
  /** Seconds of lower demand before parking idle worker machines (default 600). */
  scaleDownAfterS?: number;
  /** Optional seconds of zero active+queued work before auto-pausing the fleet (0 disables, default 0). */
  idlePauseAfterS?: number;
}
export interface OperatorOptions extends OperatorSettings {
  /** A FactoryCloudLiteFleet: the fleet this operator owns. */
  fleet: any;
  /** The keys rollouts and grows stage on the machines; read when needed, never written to the operator's files. */
  keys?: () => OperatorKeys | Promise<OperatorKeys>;
  /** The absolute SDK bundle the fleet runs (packFactorySdk(file, { worker: true })). */
  bundlePath?: string;
  /** An IssueIntake, or createIssueIntake's options without `board`. */
  intake?: IssueIntake | Record<string, unknown> | null;
  /** The app's copy of the plan, rewritten after a rollout or resize. */
  planFile?: string | null;
  /** Optional autonomous worker-machine scaling (and idle auto-pause/auto-resume). */
  autoscale?: OperatorAutoscaleOptions | null;
  /** Optional GpuPoolOperator supervised alongside the fleet and reported in status/view. */
  gpuPool?: { status(): Record<string, any> | null; tick?(): Promise<any>; readonly runningLoop?: boolean } | null;
  log?: (line: string) => void;
  now?: () => number;
}
export type OperatorRequestKind = 'rollout' | 'resize' | 'clear' | 'pause-intake' | 'resume-intake' | 'pause' | 'resume' | 'set-goal' | 'set-priority' | 'cancel-task' | 'retry-task';
/** `id` makes sending a request twice harmless; `by` says who sends it (one line, shown in the feed). */
export type OperatorRequest = { id?: string; by?: string | null } & (
  | { kind: 'rollout'; bundlePath?: string; changes?: { reasoningEffort?: string; modelProvider?: Record<string, unknown> } }
  | { kind: 'resize'; machines: number }
  | { kind: 'clear'; machine: string }
  | { kind: 'pause-intake' | 'resume-intake' | 'resume' }
  | { kind: 'pause'; why: string }
  | { kind: 'set-goal'; text: string }
  | { kind: 'set-priority'; issues: number[] }
  | { kind: 'cancel-task'; taskId: string }
  | { kind: 'retry-task'; taskId: string; freshTeam?: boolean });
/** Where a request stands (readFleetOperatorRequest, the status, the control door). */
export interface OperatorRequestRecord {
  id: string; kind: string | null; by: string | null; requestedAt: string | null;
  status: 'waiting' | 'queued' | 'running' | 'retry' | 'done' | 'failed' | 'refused'; text: string; at?: string;
}
/** What the operator's own calls other than rollout and resize return at once; `queued` when another process runs it. */
export type OperatorAnswer = { id: string; kind: OperatorRequestKind; status: OperatorRequestRecord['status']; text?: string } | { id: string; queued: true };
/** An operator call that resolves with the finished job; with `waiting` while the fleet is paused. */
export type OperatorJobAnswer = OperatorJob | (OperatorJob & { waiting: string }) | { id: string; status: 'refused' } | { id: string; queued: true };
export interface OperatorJob {
  id: string; kind: 'rollout' | 'resize'; by?: string | null; status: 'pending' | 'running' | 'retry' | 'done' | 'failed' | 'refused'; attempts: number;
  requestedAt: string; startedAt?: string; completedAt?: string; nextAt?: string; lastError?: string;
  bundlePath?: string | null; changes?: Record<string, unknown>; machines?: number; result?: any;
}
export interface MachineStatus {
  name: string; id: string; state: string; bundle: 'current' | 'older' | 'unknown'; restarts: number;
  failing: { since: string; reason: string } | null; parked: { since: string; draining: boolean; stoppedAt?: string; by?: string | null } | null;
  lastExit: { at: string | null; code: number | null; oom: boolean } | null; agents: number;
}
export interface OperatorStatus {
  at: string; state: 'running' | 'paused';
  paused: { since: string; why: string; by: string | null; stopped: boolean; stoppedAt: string | null; resuming: boolean } | null;
  goal: { text: string; setAt: string; by: string | null; told: number } | null;
  /** The issues the intake hands out first. */
  priority: number[];
  fleet: { app: string; runId: string; status: string | null; machines: number; agentsPerMachine: number; agents: number; model: string; reasoningEffort: string; endpoints: string[] | null; bundleSha256: string | null; bundlePath: string | null };
  operator: { pid: number; host: string; running: boolean; ticks: number; intervalMs: number };
  machines: MachineStatus[];
  agents: { total: number; observedAt: string; working: number; broken: number; starting: number } | null;
  job: (OperatorJob & { inFlight: string | null }) | null;
  jobs: OperatorJob[]; history: OperatorJob[];
  /** The latest 20 requests, newest first, and how many task actions still wait for the intake. */
  requests: OperatorRequestRecord[]; taskActions: number;
  /** `queue` is null while nobody knows how much waits (GitHub could not be read; `problems` says why). */
  intake: { paused: false | string; label: string | null; queue: number | null; active: number; byStatus: Record<string, number>; events: string[];
    pieces: Array<{ taskId: string; issue: number; status: string; team: number | null }> } | null;
  autoscale: (Required<OperatorAutoscaleOptions> & { lastTarget: number | null; belowSince: string | null; idleSince: string | null }) | null;
  gpuPool: Record<string, any> | null;
  problems: string[];
}
export const OPERATOR_DEFAULTS: Readonly<Required<OperatorSettings>>;
export const OPERATOR_REQUESTS: readonly OperatorRequestKind[];
export function operatorDirectory(fleetDirectory: string): string;
export function validateOperatorRequest(request: OperatorRequest): OperatorRequest;
export function requestFleetOperator(fleetDirectory: string, request: OperatorRequest): string;
export function readFleetOperatorStatus(fleetDirectory: string): OperatorStatus | null;
/** Where one request stands, or null for an id the operator does not know (it keeps the last 200). */
export function readFleetOperatorRequest(fleetDirectory: string, id: string): OperatorRequestRecord | null;

/** The control door's request kinds with their fields; `true` marks a required one. */
export const CONTROL_FIELDS: Readonly<Record<OperatorRequestKind, Record<string, boolean>>>;
export const CONTROL_KINDS: readonly OperatorRequestKind[];
export class ControlRequestError extends Error { constructor(code: string, message: string); code: string }
/** The operator request for one body sent to the control door. Throws a ControlRequestError for anything else. */
export function controlRequest(body: unknown, options?: { plan?: Record<string, any> }): OperatorRequest;
export function createFleetOperator(options: OperatorOptions): FleetOperator;
export class FleetOperator {
  constructor(options: OperatorOptions);
  readonly directory: string;
  tick(): Promise<OperatorStatus>;
  run(options?: { signal?: AbortSignal }): Promise<void>;
  acquire(): void;
  release(): void;
  rollout(change: { bundlePath?: string; reasoningEffort?: string; modelProvider?: Record<string, unknown>; id?: string }): Promise<OperatorJobAnswer> | { id: string; queued: true };
  resize(size: { machines: number; id?: string }): Promise<OperatorJobAnswer> | { id: string; queued: true };
  /** These return at once (no promise): the running operator has taken the request, or it is filed for it. */
  clear(machine: string): OperatorAnswer;
  pause(options: { why: string; by?: string | null }): OperatorAnswer;
  resume(options?: { by?: string | null }): OperatorAnswer;
  setGoal(options: { text: string; by?: string | null }): OperatorAnswer;
  setPriority(options: { issues: number[]; by?: string | null }): OperatorAnswer;
  status(): OperatorStatus | null;
  settle(): Promise<OperatorJob> | null;
  writeStatus(machines?: unknown[] | null): OperatorStatus;
  note(type: string, text: string, body?: Record<string, unknown>): void;
}
export function runOperatorCli(argv: string[], io?: { out?: NodeJS.WritableStream; err?: NodeJS.WritableStream; signal?: AbortSignal }): Promise<number>;

/** One fleet as a screen shows it (readFleetView, GET /v1/fleets). Columns are those of a FLUJO Ultrateam card. */
export type FleetColumn = 'todo' | 'doing' | 'review' | 'done';
export interface FleetView {
  schemaVersion: 1; fleetId: string; observedAt: string;
  /** paused: stopped on purpose (`paused` says why); working: a machine is up; resting: all machines stopped, the operator waits for work; not-reporting: no operator round lately. */
  state: 'paused' | 'working' | 'starting' | 'resting' | 'retired' | 'not-reporting' | 'unavailable';
  error?: 'FLEET_UNAVAILABLE';
  paused: { since: string | null; why: string | null; by: string | null; stopped: boolean; resuming: boolean } | null;
  fleet: { app: string | null; runId: string | null; status: string | null; machines: number; agentsPerMachine: number | null; model: string | null; reasoningEffort: string | null; goal: string | null; goalSetAt?: string | null; goalBy?: string | null };
  operator: { reporting: boolean; lastRoundAt: string | null; intervalMs: number; problems: string[]; job: string | null };
  intake: { queue: number | null; active: number; paused: false | string; byStatus: Record<string, number>; label?: string; priority?: number[] } | null;
  /** The GPU pool the operator looks after, when it has one. */
  gpuPool?: { at: string | null; ready: number; starting: number; stopped: number; failed: number; endpoints: number; capacity: number; inFlight: number; queued: number;
    decision: { burst: number; reason: string | null } | null; problems: string[] };
  /** When the board on m0 was last read; a resting fleet shows the board as it was then. */
  boardSeenAt: string | null;
  machines: Array<{ name: string; state: string; bundle: string; agents: number; restarts: number; failing?: true; parked?: true }>;
  members: Array<{ name: string; machine: string; role: 'lead' | 'builder' | 'reviewer'; state: 'working' | 'waiting' | 'starting' | 'broken' | 'asleep'; task: string | null; note: string | null; updatedAt: string | null; problem?: string }>;
  working: number;
  board: { counts: Record<FleetColumn, number>; total: number; tasks: Array<{ taskId: string; title: string; assignee: string | null; reviewer: string | null; status: string; column: FleetColumn; parentTask?: string; checklist?: string; checklistDone?: number; checklistTotal?: number; round?: number; issue?: number; piece?: string; updatedAt: string | null }> };
  messages: Array<{ messageId: string; from: string; to: string; text: string; at: string | null; kind?: string }>;
  feed: Array<{ at: string; type: string; text: string; by?: string | null }>;
  /** What can be changed now, per request kind, and if not, why not. `addWork` names the label that hands an issue over. */
  controls: Partial<Record<OperatorRequestKind, { available: boolean; why?: string; [key: string]: unknown }>> & { addWork?: { label: string; how: string } };
}
export const FLEET_VIEW_SCHEMA: 1;
export const FLEET_COLUMNS: readonly FleetColumn[];
export function readFleetView(directory: string, options: { fleetId: string; now?: number; messages?: number; doneTasks?: number; feedLines?: number; traceTailBytes?: number }): FleetView;
export const FLEET_PRESENTATION_CAPABILITIES: Readonly<{ fleets: true; commands: false }>;
/** With a `controlToken` (its own, never the viewer token) also the fleets' control door: POST /v1/fleets/<id>/requests. */
export function createFleetPresentationServer(options: { fleets: Array<{ id: string; directory: string }>; token: string; controlToken?: string; clock?: () => number }): import('node:http').Server;
export function startFleetPresentationServer(options: { fleets: Array<{ id: string; directory: string }>; token: string; controlToken?: string; port?: number; host?: '127.0.0.1'; clock?: () => number }): Promise<import('node:http').Server>;
