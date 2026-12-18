// Mirrors server/src/transcript.ts + review.ts (kept in sync by hand — small surface).

export type EventKind =
  | 'user_prompt'
  | 'reasoning'
  | 'assistant_text'
  | 'tool_call'
  | 'tool_result';

export interface NormEvent {
  seq: number;
  uuid: string | null;
  parentUuid: string | null;
  ts: string | null;
  isSidechain: boolean;
  kind: EventKind;
  model?: string;
  text?: string;
  injected?: boolean;
  apiError?: boolean; // assistant_text that is a synthetic API-error notice
  tool?: string;
  target?: string;
  targetKind?: string;
  input?: unknown;
  toolUseId?: string;
  forToolUseId?: string;
  ok?: boolean;
  preview?: string;
  bytes?: number;
}

export interface FileTouch {
  path: string;
  ops: string[];
  count: number;
}

export interface SessionCounts {
  prompts: number;
  assistantText: number;
  reasoning: number;
  reasoningRedacted: number;
  toolCalls: number;
  errors: number;
  byTool: Record<string, number>;
}

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  hasUnpriced: boolean;
  hasEstimated: boolean;
  byModel: Record<string, { tokens: number; costUsd: number }>;
}

export interface SessionContext {
  tokens: number;
  model: string | null;
  window: number;
  usedPct: number;
  autoCompactTokens: number;
  autoCompactPct: number;
  toCompactPct: number;
}

/**
 * A sub-agent dispatched from a session. Background agents run inside the parent
 * claude process, so a one-shot `claude -p --resume` turn can exit out from under one
 * and kill it mid-run — that's `orphaned`. Foreground agents block the turn and can't
 * be orphaned.
 */
export interface AgentInfo {
  agentId: string | null;
  toolUseId: string;
  description: string;
  agentType: string | null;
  background: boolean;
  dispatchedAt: string | null;
  endedAt: string | null;
  status: 'running' | 'completed' | 'stopped' | 'failed' | 'killed';
  orphaned: boolean;
}

/** A follow-up parked while a turn was running; sent when that turn's process exits. */
export interface QueuedTurn {
  prompt: string;
  queuedAt: string;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  images: number;
}

/** One end of a fork link: the other session + the prompt the cut was made at. */
export interface ForkRef {
  id: string;
  promptExcerpt: string;
  ts: string;
}

export interface SessionSummary {
  id: string;
  projectDir: string;
  filePath: string;
  title: string;
  cwd: string | null;
  gitBranch: string | null;
  version: string | null;
  /** Model of the newest real assistant turn — what the session is running now. */
  model: string | null;
  /** Reasoning effort of the newest assistant turn, if the CLI recorded one. */
  effort: string | null;
  /** Sub-agents dispatched from this session, and whether each one actually landed. */
  agents: AgentInfo[];
  /** Why the session stopped, when its last word was a turn-killing API error. */
  lastError: { text: string; ts: string | null } | null;
  /** Set when this session was forked off another one (git-style lineage). */
  forkedFrom?: ForkRef | null;
  /** Sessions forked off this one. */
  forks?: ForkRef[];
  /** Provider id the session last ran on (null/undefined = Anthropic subscription). */
  provider?: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  mtimeMs: number;
  sizeBytes: number;
  counts: SessionCounts;
  usage: SessionUsage;
  context: SessionContext;
}

export interface FullSession extends SessionSummary {
  events: NormEvent[];
  filesTouched: FileTouch[];
  /** Set on live (SSE) snapshots when `events` is only the tail of a huge session. */
  eventsTotal?: number;
}

export interface ProjectInfo {
  dir: string;
  cwdGuess: string;
  sessionCount: number;
}

export interface LaunchResult {
  id: string;
  cwd: string;
  projectDir: string;
  filePath: string;
  command: string;
  spawned: boolean;
}

export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface FsListing {
  path: string;
  parent: string | null;
  sep: string;
  home: string;
  roots: string[];
  entries: FsEntry[];
}

export interface ResumeResult {
  id: string;
  command: string;
  spawned: boolean;
}

export interface UsageWindow {
  label: string;
  hours: number;
  costUsd: number;
  totalTokens: number;
  sessions: number;
  hasUnpriced: boolean;
}

export interface UsageWindowsResponse {
  computedAt: string;
  windows: UsageWindow[];
}

/** An image attached to a prompt, sent to the CLI as a base64 image content block. */
export interface PromptImage {
  media_type: string; // image/png | image/jpeg | image/gif | image/webp
  data: string; // base64, WITHOUT the "data:<type>;base64," prefix
}

/** A model provider beyond Anthropic (subscription vendor or local runtime). */
export interface ProviderInfo {
  id: string;
  name: string;
  baseUrl: string;
  kind: 'anthropic-compat' | 'ollama';
  models: string[];
  hasToken: boolean;
  tokenHint: string | null;
  /** Spawn with --bare (skip CLAUDE.md/hooks/auto-memory — right for small models). */
  bare: boolean;
  /** Server-side path passed as --append-system-prompt-file. */
  instructionsFile: string | null;
}

/** A session that can be added to another session's read-only peer allowlist. */
export interface PeerCandidate {
  id: string;
  title: string;
  cwd: string | null;
  projectDir: string;
  updatedAt: string | null;
}

export interface PeersResponse {
  peers: string[];
  candidates: PeerCandidate[];
}

/** What a clicked stat/badge focuses the timeline on. */
export type Focus =
  | { type: 'kind'; kind: EventKind; label: string }
  | { type: 'prompts'; label: string }
  | { type: 'errors'; label: string }
  | { type: 'tool'; tool: string; label: string };

// ── Changeset (computed server-side; mirrors server/src/changeset.ts) ──────────

export type DiffLine = { type: 'ctx' | 'add' | 'del'; text: string };

export interface ChangeOp {
  kind: 'write' | 'edit';
  seq: number;
  ts: string | null;
  before?: string;
  after?: string;
  why?: { seq: number; text: string };
}

export interface ChangesetEntry {
  path: string;
  ops: ChangeOp[];
  isNewFile: boolean;
  fragmentsOnly: boolean;
  diff: DiffLine[];
}

/** Code-review state for a session (stored server-side under DATA_DIR/reviews). */
export type Verdict = 'approved' | 'needs-work' | 'question';

export interface FileReview {
  verdict: Verdict | null;
  note: string;
  updatedAt: string;
}

export interface SessionReview {
  files: Record<string, FileReview>;
  updatedAt: string | null;
}
