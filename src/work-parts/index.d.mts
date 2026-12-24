/// <reference types="node" />
/** Compressed rows of a graph: the nodes node `a` needs are adj[off[a]..off[a+1]). */
export interface Graph { off: Int32Array; adj: Int32Array }
export function csrOf(lists: ArrayLike<number>[]): Graph;
export function reversed(graph: Graph): Graph;
/** Strongly connected components (Tarjan); a component is numbered after everything it reaches. */
export function components(graph: Graph): { comp: Int32Array; count: number };
export interface PartitionOptions { size?: ArrayLike<number>; key?: string[]; maxObjects?: number; maxBytes?: number; hubUsers?: number; rounds?: number; progress?: (line: string) => void }
export interface Partition { partOf: Int32Array; count: number; foundation: Uint8Array; stats: { circles: number; largestCircle: number; objectsInCirclesTooLarge: number; shared: number } }
/** Cuts a graph into parts of a limited size: circles stay together when they fit, shared nodes go first, the rest by size-constrained label propagation. */
export function partition(graph: Graph, options?: PartitionOptions): Partition;
/** The order of the parts in waves (1 = first); parts in a circle share a wave. */
export function waves(graph: Graph, partOf: Int32Array, count: number, foundation?: Uint8Array): { wave: Int32Array; waves: number };
/** The order of a short list of named items, with the circles and unknown names it has. */
export function dependencyWaves(items: { id: string; dependsOn?: string[] }[]): { wave: Map<string, number>; waves: number; cycles: string[][]; unknown: { id: string; needs: string }[] };

export type PartStatus = 'planned' | 'running' | 'done' | 'needs-check' | 'failed' | 'dropped';
export const PART_STATUSES: PartStatus[];
export const STATUS_WORDS: Record<PartStatus, string>;
export type Amounts = Record<string, number>;
export interface PlannedPart { id: string; dependsOn: string[]; wave: number; [key: string]: unknown }
export interface PartPlan { parts: PlannedPart[]; stages: string[]; digest: string; createdAt: number; [key: string]: unknown }
export interface PartAttempt { attempt: number; outcome: 'done' | 'failed'; reason?: string | null; startedAt: number | null; endedAt: number; spent: Amounts; output?: string }
export interface PartState { id: string; status: PartStatus; attempt: number; stage: string | null; inputs: Record<string, string>; output: string | null; spent: Amounts; reserved: Amounts; history: PartAttempt[]; why?: string | null; staleBecause?: string[]; /** While running: the inputs that were delivered in another version since it started. */ changed?: Record<string, string>; startedAt?: number; finishedAt?: number; updatedAt?: number }
/** Where a ledger keeps its records; every call is synchronous. */
export interface LedgerStore { readPlan(): PartPlan | null; writePlan(plan: PartPlan): void; readPart(id: string): PartState | null; writePart(state: PartState): void }
/** plan.json and parts/<id>.json in a folder, each written atomically. */
export function fileLedgerStore(directory: string): LedgerStore;
export function memoryLedgerStore(): LedgerStore;
export function writeFileAtomic(file: string, text: string): void;
export class PartLedger {
  constructor(store: LedgerStore);
  static create(store: LedgerStore, plan: { parts: { id: string; dependsOn?: string[]; wave?: number; [key: string]: unknown }[]; stages?: string[]; [key: string]: unknown }, options?: { replace?: boolean; clock?: () => number }): PartLedger;
  static fresh(id: string): PartState;
  readonly plan: PartPlan;
  updatePlan(patch: Record<string, unknown>): PartPlan;
  ids(): string[];
  planned(id: string): PlannedPart;
  part(id: string): PartState;
  parts(): PartState[];
  start(id: string, options?: { inputs?: Record<string, string>; reserve?: Amounts; at?: number; note?: string }): PartState;
  stage(id: string, stage: string, options?: { at?: number }): PartState;
  nextStage(id: string): string | null;
  finish(id: string, options: { output: string; spent?: Amounts; at?: number }): { state: PartState; stale: string[] };
  fail(id: string, options?: { reason?: string; spent?: Amounts; at?: number }): PartState;
  retry(id: string, options?: { reason?: string; at?: number }): PartState;
  /** The part is no longer wanted: the others go on without it, until `resume` puts it back where it stood. */
  drop(id: string, options?: { spent?: Amounts; at?: number }): PartState;
  resume(id: string, options?: { at?: number }): PartState;
  delivered(key: string, digest: string, options?: { at?: number; except?: string }): string[];
  inputsOf(id: string): Record<string, string>;
  ready(options?: { statuses?: PartStatus[] }): string[];
  counts(): Record<PartStatus, number>;
  complete(): boolean;
  totals(): { spent: Amounts; reserved: Amounts };
}

export interface BudgetLine { limit: number; spent: number; reserved: number; left: number }
/** What the next part may spend, or the limit that is reached. */
export function shareFor(input: { limits?: Amounts; spent?: Amounts; reserved?: Amounts; slots?: number; waiting?: number; floor?: Amounts }): { share: Amounts } | { refused: string; left: number; cap: number };
export function budgetState(limits?: Amounts, totals?: { spent?: Amounts; reserved?: Amounts }): Record<string, BudgetLine>;
export function ledgerShare(ledger: PartLedger, limits: Amounts, options?: { slots?: number; floor?: Amounts; waiting?: number }): { share: Amounts } | { refused: string; left: number; cap: number };
export function budgetText(state: Record<string, BudgetLine>, units?: Record<string, string>): string;
