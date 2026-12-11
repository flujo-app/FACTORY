/** A local team board hosted inside an app's own process: `import { FactoryTeam } from 'flujo-factory/team'`. */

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
  waitForWork(options?: { signal?: AbortSignal; nudgeMs?: number }): Promise<WaitResult>;
}

export class FactoryTeam {
  constructor(database: string, options?: { cwd?: string; env?: Record<string, string | undefined>; allowedScopes?: string[] });
  readonly database: string;
  readonly cwd: string;
  readonly workers: unknown;
  create(input: TeamInput): unknown;
  addMember(input: TeamAgentInput): unknown;
  members(): TeamMemberRecord[];
  member(agentId: string, options?: { cwd?: string; allowedScopes?: string[] }): FactoryTeamMember;
  supervisor(options?: { cwd?: string }): FactoryTeamMember;
  status(): Promise<any>;
  subscribe(listener: (batch: TeamBatch) => void): () => void;
  changes(options?: { after?: string | 0; signal?: AbortSignal }): AsyncGenerator<TeamBatch>;
  notify(): void;
  close(): void;
}

export const MESSAGE_KINDS: MessageKind[];
export const CHECKLIST_STATUSES: Array<'pending' | 'in_progress' | 'done' | 'cancelled'>;
