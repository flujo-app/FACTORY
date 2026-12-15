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
export type OperatorRequest =
  | { kind: 'rollout'; id?: string; bundlePath?: string; changes?: { reasoningEffort?: string; modelProvider?: Record<string, unknown> } }
  | { kind: 'resize'; id?: string; machines: number }
  | { kind: 'clear'; id?: string; machine: string }
  | { kind: 'pause-intake' | 'resume-intake'; id?: string };
export interface OperatorJob {
  id: string; kind: 'rollout' | 'resize'; status: 'pending' | 'running' | 'retry' | 'done' | 'failed' | 'refused'; attempts: number;
  requestedAt: string; startedAt?: string; completedAt?: string; nextAt?: string; lastError?: string;
  bundlePath?: string | null; changes?: Record<string, unknown>; machines?: number; result?: any;
}
export interface MachineStatus {
  name: string; id: string; state: string; bundle: 'current' | 'older' | 'unknown'; restarts: number;
  failing: { since: string; reason: string } | null; parked: { since: string; draining: boolean; stoppedAt?: string } | null;
  lastExit: { at: string | null; code: number | null; oom: boolean } | null; agents: number;
}
export interface OperatorStatus {
  at: string;
  fleet: { app: string; runId: string; status: string | null; machines: number; agentsPerMachine: number; agents: number; model: string; reasoningEffort: string; endpoints: string[] | null; bundleSha256: string | null; bundlePath: string | null };
  operator: { pid: number; host: string; running: boolean; ticks: number; intervalMs: number };
  machines: MachineStatus[];
  agents: { total: number; observedAt: string; working: number; broken: number; starting: number } | null;
  job: (OperatorJob & { inFlight: string | null }) | null;
  jobs: OperatorJob[]; history: OperatorJob[];
  intake: { paused: false | string; queue: number | null; active: number; byStatus: Record<string, number>; events: string[] } | null;
  autoscale: (Required<OperatorAutoscaleOptions> & { lastTarget: number | null; belowSince: string | null; idleSince: string | null }) | null;
  gpuPool: Record<string, any> | null;
  problems: string[];
}
export const OPERATOR_DEFAULTS: Readonly<Required<OperatorSettings>>;
export function operatorDirectory(fleetDirectory: string): string;
export function validateOperatorRequest(request: OperatorRequest): OperatorRequest;
export function requestFleetOperator(fleetDirectory: string, request: OperatorRequest): string;
export function readFleetOperatorStatus(fleetDirectory: string): OperatorStatus | null;
export function createFleetOperator(options: OperatorOptions): FleetOperator;
export class FleetOperator {
  constructor(options: OperatorOptions);
  readonly directory: string;
  tick(): Promise<OperatorStatus>;
  run(options?: { signal?: AbortSignal }): Promise<void>;
  acquire(): void;
  release(): void;
  rollout(change: { bundlePath?: string; reasoningEffort?: string; modelProvider?: Record<string, unknown>; id?: string }): Promise<OperatorJob | { id: string; queued: true }>;
  resize(size: { machines: number; id?: string }): Promise<OperatorJob | { id: string; queued: true }>;
  clear(machine: string): Promise<OperatorJob | { id: string; queued: true }>;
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
  /** working: a machine is up; resting: all machines stopped, the operator waits for work; not-reporting: no operator round lately. */
  state: 'working' | 'starting' | 'resting' | 'retired' | 'not-reporting' | 'unavailable';
  error?: 'FLEET_UNAVAILABLE';
  fleet: { app: string | null; runId: string | null; status: string | null; machines: number; agentsPerMachine: number | null; model: string | null; reasoningEffort: string | null; goal: string | null };
  operator: { reporting: boolean; lastRoundAt: string | null; intervalMs: number; problems: string[]; job: string | null };
  intake: { queue: number | null; active: number; paused: false | string; byStatus: Record<string, number> } | null;
  /** When the board on m0 was last read; a resting fleet shows the board as it was then. */
  boardSeenAt: string | null;
  machines: Array<{ name: string; state: string; bundle: string; agents: number; restarts: number; failing?: true; parked?: true }>;
  members: Array<{ name: string; machine: string; role: 'lead' | 'builder' | 'reviewer'; state: 'working' | 'waiting' | 'starting' | 'broken' | 'asleep'; task: string | null; note: string | null; updatedAt: string | null; problem?: string }>;
  working: number;
  board: { counts: Record<FleetColumn, number>; total: number; tasks: Array<{ taskId: string; title: string; assignee: string | null; reviewer: string | null; status: string; column: FleetColumn; parentTask?: string; checklist?: string; checklistDone?: number; checklistTotal?: number; round?: number; updatedAt: string | null }> };
  messages: Array<{ messageId: string; from: string; to: string; text: string; at: string | null; kind?: string }>;
  feed: Array<{ at: string; type: string; text: string }>;
}
export const FLEET_VIEW_SCHEMA: 1;
export const FLEET_COLUMNS: readonly FleetColumn[];
export function readFleetView(directory: string, options: { fleetId: string; now?: number; messages?: number; doneTasks?: number; feedLines?: number; traceTailBytes?: number }): FleetView;
export const FLEET_PRESENTATION_CAPABILITIES: Readonly<{ fleets: true; commands: false }>;
export function createFleetPresentationServer(options: { fleets: Array<{ id: string; directory: string }>; token: string; clock?: () => number }): import('node:http').Server;
export function startFleetPresentationServer(options: { fleets: Array<{ id: string; directory: string }>; token: string; port?: number; host?: '127.0.0.1'; clock?: () => number }): Promise<import('node:http').Server>;
