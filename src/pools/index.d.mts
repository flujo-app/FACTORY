/// <reference types="node" />

export type ReplicaState = 'ready' | 'starting' | 'stopped' | 'failed';
export const REPLICA_STATES: readonly ReplicaState[];

export interface WarmWindow {
  from: string;
  to: string;
  burstMin: number;
  timeZone?: string;
}

export interface AutoscalePolicyInput {
  seatsPerReplica: number;
  targetFill?: number;
  baseline?: number;
  burstMin?: number;
  burstMax: number;
  scaleDownAfterS?: number;
  burstUsdPerHour?: number | null;
  maxBurstUsdPerHour?: number | null;
  burstForSlowLane?: boolean;
  warmWindows?: WarmWindow[];
}

export interface AutoscalePolicy extends Readonly<Required<AutoscalePolicyInput>> {}

export interface AutoscaleObservation {
  demand: number;
  queued?: number;
  slowDemand?: number;
  slowQueued?: number;
  baselineReady?: number;
  burstReady?: number;
  burstStarting?: number;
  autoDrain?: boolean;
}

export interface AutoscaleState {
  belowSince?: number | null;
  lastTarget?: number;
}

export interface AutoscaleDecision {
  burst: number;
  change: number;
  reason: string;
  floors: { wanted: number; holding: number; warm: number; ceiling: number };
  state: AutoscaleState;
}

export function autoscalePolicy(input: AutoscalePolicyInput): AutoscalePolicy;
export function warmFloor(policy: AutoscalePolicy, nowMs: number): number;
export function decide(policy: AutoscalePolicy | AutoscalePolicyInput, observation: AutoscaleObservation, state: AutoscaleState | undefined, nowMs: number): AutoscaleDecision;

export interface LadderPrices {
  fixedMonthlyUsd: number;
  burstHourlyUsd: number;
  setupUsd?: number;
  setupMonths?: number;
}

export interface BaselineAdvice {
  best: number;
  current: number;
  enoughHistory: boolean;
  hours: number;
  costs: Array<{ fixed: number; usdPerMonth: number }>;
  savingPerMonth: number;
  need: { p0: number; p50: number; p90: number; max: number } | null;
}

export function adviseBaseline(input: { hourlyNeed: number[]; prices: LadderPrices; current?: number; minHours?: number }): BaselineAdvice;
export function ladderStep(input: { dailyBest: number[]; current: number; upDays?: number; downDays?: number }): { move: 'add' | 'release' | 'hold'; to: number; reason: string };
export function commitCount(input: { dailyBest: number[]; days?: number }): number;
export function needFromSeats(seatsPerHour: number[], options: { seatsPerReplica: number; targetFill?: number }): number[];

export interface SlowLaneTier {
  rank?: number;
  heavyAt: number;
}

export interface SlowLaneTicket {
  id: number;
  user: string;
  tier: string;
  lane: 'normal' | 'slow' | 'aged';
  waitedMs: number;
  release(cost?: number): void;
}

export interface SlowLaneDemand {
  demand: number;
  queued: number;
  slowDemand: number;
  slowQueued: number;
}

export interface SlowLane {
  acquire(options: { user: string; tier: string; signal?: AbortSignal }): Promise<SlowLaneTicket>;
  run<T>(options: { user: string; tier: string; signal?: AbortSignal }, fn: (ticket: SlowLaneTicket) => Promise<T> | T): Promise<T>;
  charge(user: string, amount: number): number;
  usage(user: string, tier: string): { user: string; tier: string; lane: 'normal' | 'slow'; score: number; heavyAt: number; halfLifeS: number; backInNormalLaneS: number };
  setCapacity(n: number): void;
  demand(): SlowLaneDemand;
  snapshot(): Record<string, any>;
  prune(below?: number): void;
  exportScores(): Record<string, number>;
  restore(saved: Record<string, number>): void;
  tick(): void;
  close(): void;
  readonly tiers: Readonly<Record<string, Readonly<{ name: string; rank: number; heavyAt: number }>>>;
}

export class SlowLaneAbort extends Error {
  cause: unknown;
  constructor(reason?: unknown);
}

export function createSlowLane(options: {
  capacity?: number;
  tiers: Record<string, SlowLaneTier>;
  halfLifeS?: number;
  reserveForNormal?: number;
  maxSlowWaitS?: number;
  now?: () => number;
}): SlowLane;

export interface PoolBackend {
  observe(): Promise<{ ready: number; starting: number; stopped: number; failed: number; replicas: Array<{ id: string; state: ReplicaState; where?: string | null; [key: string]: unknown }> }>;
  scaleTo(n: number): Promise<{ ready: number; started: string[]; stopped: string[] }>;
  retire(): Promise<{ removed: string[] }>;
  endpoints?(): Promise<Array<{ id: string; url?: string; baseUrl?: string; key?: string | null; gpu?: string | null; placement?: unknown; usdPerHour?: number | null; inputModalities?: string[] | null }>>;
  tidy?(): Promise<void>;
  inputModalities?(): Promise<string[] | null>;
  /** The front door hands over a reader of the requests each replica is answering, so a busy one is not stopped. */
  useLoad?(read: (() => Record<string, number> | null) | null): void;
  servesOnDemand?: boolean;
}

export function checkPoolName(name: string): string;
export function summarize(replicas: Array<{ id: string; state: ReplicaState; where?: string | null }>): { ready: number; starting: number; stopped: number; failed: number; replicas: Array<{ id: string; state: ReplicaState; where?: string | null }> };
export function reconcile(options: { burst: PoolBackend; baseline?: PoolBackend | null; policy: AutoscalePolicy | AutoscalePolicyInput; demand: SlowLaneDemand; state?: AutoscaleState; now?: number }): Promise<{ decision: AutoscaleDecision; applied: any; observed: { burst: any; baseline: any }; state: AutoscaleState }>;

export interface RouterGpu {
  id: string;
  url?: string;
  baseUrl?: string;
  key?: string | null;
}

export function rendezvousRank(taskId: string, gpuIds: string[]): string[];
export function collectStream(api: 'chat' | 'responses' | 'anthropic', events: Array<{ event?: string; data: unknown }>): Record<string, any>;
export function createPinRegistry(options: { gpus: Array<{ id: string }>; allowEmpty?: boolean; downMs?: number | null; now?: () => number }): {
  pin(taskId: string): string;
  markDown(gpuId: string): string[];
  markUp(gpuId: string): void;
  setGpus(nextGpus: Array<{ id: string }>): { added: string[]; removed: string[]; moved: string[] };
  snapshot(): { gpus: Array<{ id: string; up: boolean }>; pins: Record<string, string> };
  reader(options?: { autoPin?: boolean }): { get(taskId: string): string | null; report(gpuId: string, ok: boolean): void };
};
export function startModelRouter(options: {
  gpus?: RouterGpu[];
  allowEmpty?: boolean;
  registry: { get(taskId: string): string | null | Promise<string | null>; report?(gpuId: string, ok: boolean): unknown };
  clientKeys: string[];
  host?: string;
  port?: number;
  timeouts?: { connectMs?: number; firstByteMs?: number; idleMs?: number; downMs?: number };
  slowLane?: SlowLane | null;
  userOf?: ((request: import('node:http').IncomingMessage, taskId: string) => string) | null;
  tierOf?: ((request: import('node:http').IncomingMessage, taskId: string, user: string) => string) | null;
  onDemand?: ((demand: SlowLaneDemand) => unknown) | null;
  allowPlainRoutes?: boolean;
  onUsage?: (record: Record<string, any>) => unknown;
  onExchange?: (event: Record<string, any>) => unknown;
}): Promise<{ url: string; setGpus(nextGpus: RouterGpu[]): { gpus: string[] }; gpus(): Array<{ id: string; url: string }>; inFlight(): Record<string, number>; close(): Promise<void> }>;

export interface GpuPoolOperatorOptions {
  burst: PoolBackend;
  baseline?: PoolBackend | null;
  policy: AutoscalePolicy | AutoscalePolicyInput;
  directory?: string | null;
  tiers?: Record<string, SlowLaneTier>;
  halfLifeS?: number;
  reserveForNormal?: number;
  maxSlowWaitS?: number;
  router?: boolean;
  clientKeys?: string[] | null;
  staticEndpoints?: Array<RouterGpu & { inputModalities?: string[] | null }> | null;
  host?: string;
  port?: number;
  publicUrl?: string | null;
  allowPlainRoutes?: boolean;
  autoPin?: boolean;
  userOf?: ((request: import('node:http').IncomingMessage, taskId: string) => string) | null;
  tierOf?: ((request: import('node:http').IncomingMessage, taskId: string, user: string) => string) | null;
  timeouts?: { connectMs?: number; firstByteMs?: number; idleMs?: number; downMs?: number };
  onUsage?: (record: Record<string, any>) => unknown;
  onExchange?: (event: Record<string, any>) => unknown;
  onDemand?: ((demand: SlowLaneDemand) => unknown) | null;
  intervalMs?: number;
  startingIntervalMs?: number;
  tidyEveryMs?: number;
  feedLines?: number;
  log?: (line: string) => void;
  now?: (() => number) | null;
}

export const GPU_POOL_OPERATOR_DEFAULTS: Readonly<Record<string, any>>;
export function gpuPoolDirectory(directory: string): string;
export function readGpuPoolStatus(directory: string): Record<string, any> | null;
export function createGpuPoolOperator(options: GpuPoolOperatorOptions): GpuPoolOperator;

export class GpuPoolOperator {
  constructor(options: GpuPoolOperatorOptions);
  readonly burst: PoolBackend;
  readonly baseline: PoolBackend | null;
  readonly policy: AutoscalePolicy;
  readonly lane: SlowLane;
  readonly registry: ReturnType<typeof createPinRegistry>;
  readonly clientKey: string | null;
  readonly url: string | null;
  readonly runningLoop: boolean;
  start(): Promise<{ url: string | null; clientKey: string | null }>;
  tick(): Promise<Record<string, any>>;
  run(options?: { signal?: AbortSignal }): Promise<void>;
  stop(): Promise<void>;
  retire(): Promise<{ removed: string[] }>;
  wake(): void;
  status(): Record<string, any> | null;
  modelProvider(options?: Record<string, any>): Record<string, any>;
  note(type: string, text: string, body?: Record<string, unknown>): void;
}

export class FlyMachinesError extends Error {
  status: number;
  body: unknown;
}
export const FLY_MACHINES_API: string;
export function flyMachinesBackend(options: Record<string, any>): PoolBackend;
export function sshDockerBackend(options: Record<string, any>): PoolBackend;
export function sshRunner(options: Record<string, any>): (...args: any[]) => Promise<any>;
export function shellQuote(value: string): string;
export function modalFunctionsBackend(options: Record<string, any>): PoolBackend;
export function modalHelper(options: Record<string, any>): (...args: any[]) => Promise<any>;
export function runpodModelsBackend(options: Record<string, any>): PoolBackend & {
  retireStopped(filter: (status: Record<string, any>) => boolean): string[];
  tidy(options?: { checked?: boolean }): Promise<void>;
  endpoints(): Promise<Array<{ id: string; baseUrl: string; key: string; gpu: string | null; placement: unknown; usdPerHour: number | null; inputModalities: string[] | null }>>;
  inputModalities(): Promise<string[] | null>;
  useLoad(read: (() => Record<string, number> | null) | null): void;
  settle(): Promise<void>;
};
