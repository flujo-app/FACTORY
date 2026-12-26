/** A local team board hosted inside an app's own process: `import { FactoryTeam } from 'flujo-factory/team'`. */

import type { VerificationGate, VerificationResult } from './workflows/index.mjs';

export type AgentRole = 'developer' | 'verifier' | 'watcher' | 'coordinator';
export type MessageKind = 'question' | 'answer' | 'progress' | 'blocker' | 'handoff';

export interface TeamAgentInput { id: string; role?: AgentRole; parentId?: string; budgetCents?: number; purpose?: string }
export interface TeamInput { mission: string; agents?: TeamAgentInput[]; budgetCents?: number; maxCells?: number; maxDepth?: number; growthMode?: 'budget-only' }
export interface TeamMemberRecord { id: string; parentId: string | null; role: AgentRole; status: string; purpose: string }

/** One tool as MCP lists it. */
export interface BoardTool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean; [key: string]: unknown };
  annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
}

export type BoardAction =
  | { taskId: string; action: 'claim' | 'continue' | 'integrate' | 'review' | 'revise'; candidateId: string | null }
  | { action: 'read_messages'; unread: number };

export interface MemberPending { open: number; actions: BoardAction[]; unread: number; fingerprint: string; done: boolean }
export interface WaitResult extends MemberPending { reason: 'work' | 'nudge' | 'done' | 'aborted' }

export type TeamEvent =
  | { topic: 'task' | 'review'; type: string; taskId: string | null; agentId: string | null; details: Record<string, unknown>; at: string }
  | { topic: 'message'; type: 'message_sent'; messageId: string; from: string; to: string; audience: 'direct' | 'team'; text: string; kind?: MessageKind; replyTo?: string; groupId?: string; mentions?: string[]; taskId?: string; at: string }
  | { topic: 'message'; type: 'messages_read'; agentId: string; count: number; messageIds: string[]; at: string }
  | { topic: 'worker'; type: 'worker_state'; agentId: string; state: string; turns: number; reason?: string; error?: string; at: string }
  | { topic: 'team'; type: 'paused' | 'resumed'; at: string };
export interface TeamBatch { events: TeamEvent[]; cursor: string; more?: boolean }

export class FactoryTeamMember {
  readonly agentId: string;
  readonly role: AgentRole;
  readonly cwd: string;
  /** Exactly the tools `factory-mcp <board> --actor <agentId>` lists. */
  readonly tools: BoardTool[];
  /** The text factory-mcp gives this agent's connection. */
  readonly instructions: string;
  /** The job-board part (always kept), the role part (or `rolePrompt`), then `instructions`. */
  prompt(options?: { instructions?: string; rolePrompt?: string }): string;
  /** Runs one tool under this agent's name; refusals throw an Error (with `code` where the board gives one). */
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  pending(): MemberPending;
  /** Waits for work; while waiting, tasks past their time limit are released every `limitCheckMs` (default 30 seconds). */
  waitForWork(options?: { signal?: AbortSignal; nudgeMs?: number; limitCheckMs?: number }): Promise<WaitResult>;
  /** One turn of this agent ended, for the no-progress limit (maxIdleTurns) of its tasks. */
  recordTurn(options?: { turnId?: string }): { agentId: string; counted: { taskId: string; idleTurns: number }[]; released: TaskRelease[]; duplicate?: boolean; progressed?: boolean };
}

export interface TeamAgentNow { id: string; role: AgentRole; status: string; unread: number; open: number; done: boolean }
/** `tasks` as factory_workflow {action:"list"} gives them, `workers` as factory_workers does. */
export interface TeamOverview { tasks: any[]; workers: any[]; agents: TeamAgentNow[] }
/** The process that runs a test, and when it was started. */
export interface TestRunProcess { runId: string; pid: number | null; startedAt: number }
/** A test of a hand-in that cannot run: `gate` as the task has it, `reason` what the task's owner reads. */
export interface FailedTestInput { candidateId: string; gate: VerificationGate; runId: string; reason: string }
/** The newest `last` events, or the next page after a cursor (0: from the beginning). */
export type TeamEventsWanted = { after?: string | 0; last?: undefined } | { last: number };

export class FactoryTeam {
  constructor(database: string, options?: { cwd?: string; env?: Record<string, string | undefined>; allowedScopes?: string[]; keepOpen?: boolean });
  readonly database: string;
  readonly cwd: string;
  readonly workers: unknown;
  create(input: TeamInput): unknown;
  addMember(input: TeamAgentInput): unknown;
  members(): TeamMemberRecord[];
  member(agentId: string, options?: { cwd?: string; allowedScopes?: string[] }): FactoryTeamMember;
  supervisor(options?: { cwd?: string }): FactoryTeamMember;
  status(): Promise<any>;
  /** The whole team in one look at the board. */
  overview(): TeamOverview;
  /** Events that are there already, at once. */
  events(options?: TeamEventsWanted): TeamBatch;
  subscribe(listener: (batch: TeamBatch) => void): () => void;
  changes(options?: { after?: string | 0; signal?: AbortSignal }): AsyncGenerator<TeamBatch>;
  /** Releases the tasks whose time limit (maxTaskMinutes) passed. */
  enforceLimits(options?: { now?: number }): { released: TaskRelease[] };
  /** One run of a test, or null when the board has none with this id. */
  testRun(runId: string): TestRunProcess | null;
  /** Sends a hand-in back because one of its tests cannot run at all. */
  recordFailedTest(input: FailedTestInput): VerificationResult;
  notify(): void;
  close(): void;
}

/** What stays the same of one agent. */
export interface BesideMemberAbout { role: AgentRole; cwd: string; tools: BoardTool[]; instructions: string }

/** One agent of a `BesideTeam`. An agent the team does not have is refused by the first call. */
export class BesideMember {
  readonly agentId: string;
  about(): Promise<BesideMemberAbout>;
  prompt(options?: { instructions?: string; rolePrompt?: string }): Promise<string>;
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  pending(): Promise<MemberPending>;
  waitForWork(options?: { signal?: AbortSignal; nudgeMs?: number; limitCheckMs?: number }): Promise<WaitResult>;
  recordTurn(options?: { turnId?: string }): Promise<ReturnType<FactoryTeamMember['recordTurn']>>;
}

/** A `FactoryTeam` whose board is read and written in a thread of its own, so a slow disk never holds up the host. */
export class BesideTeam {
  constructor(database: string, options?: { cwd?: string; allowedScopes?: string[] });
  readonly database: string;
  create(input: TeamInput): Promise<unknown>;
  addMember(input: TeamAgentInput): Promise<unknown>;
  members(): Promise<TeamMemberRecord[]>;
  member(agentId: string, options?: { cwd?: string; allowedScopes?: string[] }): BesideMember;
  supervisor(options?: { cwd?: string; allowedScopes?: string[] }): BesideMember;
  status(): Promise<any>;
  overview(): Promise<TeamOverview>;
  events(options?: TeamEventsWanted): Promise<TeamBatch>;
  /** With `after`, everything since that cursor comes first. */
  subscribe(listener: (batch: TeamBatch) => void, options?: { after?: string | 0 }): () => void;
  enforceLimits(options?: { now?: number }): Promise<{ released: TaskRelease[] }>;
  testRun(runId: string): Promise<TestRunProcess | null>;
  recordFailedTest(input: FailedTestInput): Promise<VerificationResult>;
  notify(): void;
  close(): Promise<void>;
}

/** One time a limit took a task from its owner: to its lead, another agent, or the supervisor (paused). */
export interface TaskRelease { taskId: string; at: number; rule: 'time-limit' | 'no-progress'; reason: string; from: string; to: string }

export const MESSAGE_KINDS: MessageKind[];
export const CHECKLIST_STATUSES: Array<'pending' | 'in_progress' | 'done' | 'cancelled'>;
