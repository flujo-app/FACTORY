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
