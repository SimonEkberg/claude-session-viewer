import fs from 'node:fs';
import path from 'node:path';
import { priceUsage, type RawUsage } from './pricing.js';
import { computeContext, type SessionContext } from './context.js';
import { agentOutcome } from './subagents.js';

/**
 * The transcript parser + normalizer.
 *
 * A Claude Code transcript is JSONL: one event per line. Most lines are bookkeeping
 * (queue-operation, file-history-snapshot, ai-title, last-prompt, attachment). The
 * events that carry the actual decision-making live in `type: "assistant"` and
 * `type: "user"` messages, whose `message.content[]` is an array of typed blocks:
 *
 *   assistant → thinking  (the WHY — stated reasoning)
 *             → text      (conclusions / explanations to the user)
 *             → tool_use  (the WHAT — {name, input, id})
 *   user      → tool_result ({tool_use_id, content, is_error})  ← result of a tool_use
 *             → text        (a real user prompt, or an injected system-reminder)
 *
 * We flatten those into a single ordered stream of NormEvent — the "decision map".
 * A tool_result links back to its tool_use via forToolUseId, so the UI can render
 * action→result as one unit and other agents can follow cause→effect.
 */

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

  // user_prompt / assistant_text / reasoning
  text?: string;
  injected?: boolean; // user_prompt that is actually a system-reminder / slash-command scaffold
  apiError?: boolean; // assistant_text that is a synthetic API-error notice, not model output

  // tool_call
  tool?: string;
  target?: string; // human summary of what the tool acted on (file path, command, url, query…)
  targetKind?: string; // file | command | url | query | pattern | agent | workflow | meta | other
  input?: unknown;
  toolUseId?: string;

  // tool_result
  forToolUseId?: string;
  ok?: boolean;
  preview?: string;
  bytes?: number;
}

export interface FileTouch {
  path: string;
  ops: string[]; // read | edit | write
  count: number;
}

export interface SessionCounts {
  prompts: number;
  assistantText: number;
  reasoning: number;
  /** thinking blocks present but empty (encrypted/redacted signature-only) — no plaintext to show */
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
  /** true if any assistant message used a model with no known price at all (cost is a lower bound) */
  hasUnpriced: boolean;
  /** true if any cost was priced via family fallback (an unknown model priced by tier) */
  hasEstimated: boolean;
  byModel: Record<string, { tokens: number; costUsd: number }>;
}

/**
 * A sub-agent dispatched from this session with the Agent/Task tool.
 *
 * Background ("async") agents live inside the parent claude process: the dispatch
 * returns immediately and the report arrives later as a <task-notification>. If the
 * process exits first — which is what a one-shot `claude -p --resume` turn does
 * shortly after it replies — the agent is killed mid-run and its work is lost. Claude
 * Code reports that as a notification with status "stopped"/"killed", which is what
 * `orphaned` keys off. Foreground agents return their report as the tool result, so
 * they can never be orphaned.
 */
export interface AgentInfo {
  agentId: string | null; // internal id (async dispatches only)
  toolUseId: string;
  description: string;
  agentType: string | null;
  background: boolean;
  dispatchedAt: string | null;
  endedAt: string | null;
  status: "running" | "completed" | "stopped" | "failed" | "killed";
  /** Started in the background and never came back: killed with the parent process. */
  orphaned: boolean;
}

export interface SessionSummary {
  id: string;
  projectDir: string;
  filePath: string;
  title: string;
  cwd: string | null;
  gitBranch: string | null;
  version: string | null;
  /** Model of the NEWEST real assistant turn — what the session is running now. */
  model: string | null;
  /** Reasoning effort of the newest assistant turn (low|medium|high|xhigh|max), if the CLI recorded one. */
  effort: string | null;
  /** Sub-agents dispatched from this session, and whether each one actually landed. */
  agents: AgentInfo[];
  /** Set when the session's last word was a turn-killing API error (limit hit,
   *  auth expiry, …): why it stopped, so the UI never shows a silent halt. */
  lastError: { text: string; ts: string | null } | null;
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
  /**
   * Set on live (SSE) snapshots when `events` is only the tail of a huge session:
   * the true total, so the UI can say "showing the latest N of M".
   */
  eventsTotal?: number;
}

const RESULT_PREVIEW_MAX = 4000;

/**
 * Leading markers of user-type messages that were injected by the Claude Code
 * harness rather than typed by the human. Anything matching these renders as
 * scaffolding (injected), never as the user's own prompt. Kept as a list so new
 * wrapper tags are a one-line addition.
 */
const INJECTED_PREFIXES = [
  '<system-reminder>',
  '<command-', // <command-name>/<command-message>/<command-args> slash-command scaffold
  '<local-command', // <local-command-caveat>, <local-command-stdout>
  '<task-notification>', // background task/agent completion notices
  '[SYSTEM NOTIFICATION', // harness preface variant for task notifications
  '[Request interrupted', // synthetic marker when the user interrupts a tool
  '<ide_', // IDE integration notices, e.g. <ide_opened_file>, <ide_selection>
  'Caveat:', // "Caveat: The messages below were generated by the user while running local commands."
];

function firstLine(s: unknown, max = 200): string {
  return String(s ?? '').split('\n')[0].slice(0, max);
}

/** Reduce a tool_use input to a one-line human summary + a kind for iconography. */
function summarizeTool(name: string, input: any): { target?: string; targetKind?: string } {
  // MCP tools are named mcp__<server>__<tool> — surface them readably (e.g. the
  // session-collaboration peers server: "peers · read_peer (<id>)").
  if (name.startsWith('mcp__')) {
    const parts = name.split('__');
    const server = parts[1] || '?';
    const tool = parts.slice(2).join('__') || '?';
    const arg = input && typeof input === 'object' ? input.session_id || input.query || input.path || '' : '';
    return { target: `${server} · ${tool}${arg ? ` (${arg})` : ''}`, targetKind: 'agent' };
  }
  if (!input || typeof input !== 'object') return { targetKind: 'meta' };
  switch (name) {
    case 'Read':
    case 'Edit':
    case 'Write':
      return { target: input.file_path, targetKind: 'file' };
    case 'NotebookEdit':
      return { target: input.notebook_path, targetKind: 'file' };
    case 'Grep':
      return {
        target: `${input.pattern}${input.glob ? ` (${input.glob})` : ''}${input.path ? ` in ${input.path}` : ''}`,
        targetKind: 'pattern',
      };
    case 'Glob':
      return { target: `${input.pattern}${input.path ? ` in ${input.path}` : ''}`, targetKind: 'pattern' };
    case 'Bash':
    case 'PowerShell':
      return { target: firstLine(input.command), targetKind: 'command' };
    case 'WebFetch':
      return { target: input.url, targetKind: 'url' };
    case 'WebSearch':
      return { target: input.query, targetKind: 'query' };
    case 'Task':
    case 'Agent':
      return { target: input.description || input.subagent_type || 'sub-agent', targetKind: 'agent' };
    case 'ToolSearch':
      return { target: input.query, targetKind: 'query' };
    case 'TodoWrite':
      return { target: `${(input.todos || []).length} todos`, targetKind: 'meta' };
    case 'Workflow':
      return { target: input.name || 'inline script', targetKind: 'workflow' };
    case 'Skill':
      return { target: input.skill, targetKind: 'meta' };
    default:
      try {
        return { target: firstLine(JSON.stringify(input), 160), targetKind: 'other' };
      } catch {
        return { targetKind: 'other' };
      }
  }
}

/** tool_result.content is either a string or an array of blocks; flatten to text. */
function resultText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === 'string'
          ? b
          : b?.type === 'text'
            ? b.text
            : b?.type === 'image'
              ? '[image]'
              : JSON.stringify(b),
      )
      .join('\n');
  }
  if (content == null) return '';
  return JSON.stringify(content);
}

/**
 * Resumable transcript parser.
 *
 * A live turn appends to the transcript many times per second, and the old
 * whole-file parse cost ~300 ms on a 70 MB session — per SSE tick, on the event
 * loop. Appends are the ONLY way these files grow, so the parser keeps its
 * accumulator state and a byte offset, and each parse() consumes just the new
 * bytes. A file that shrank or was replaced resets to a full parse.
 *
 * Torn tails: bytes after the last newline are held (as bytes, so a UTF-8
 * character split across reads never gets decoded in half) and consumed once the
 * line completes — except a tail that already parses as complete JSON, which is a
 * finished final line without a trailing newline and is consumed immediately,
 * matching what the whole-file parse always did.
 */
export class TranscriptParser {
  readonly filePath: string;

  private offset = 0; // absolute file position consumed so far
  private carry: Buffer | null = null; // bytes after the last newline

  private events: NormEvent[] = [];
  private title = '';
  private cwd: string | null = null;
  private gitBranch: string | null = null;
  private version: string | null = null;
  private model: string | null = null;
  private effort: string | null = null;
  // Agent dispatches, keyed both ways: by the tool_use that started them (to attach
  // the launch result) and by agentId (to attach the completion notification).
  private agentsByToolUse = new Map<string, AgentInfo>();
  private agentsById = new Map<string, AgentInfo>();
  private createdAt: string | null = null;
  private updatedAt: string | null = null;

  private byTool: Record<string, number> = {};
  private toolCalls = 0;
  private errors = 0;
  private prompts = 0;
  private assistantText = 0;
  private reasoning = 0;
  private reasoningRedacted = 0;
  private files: Record<string, { path: string; ops: Set<string>; count: number }> = {};

  private seq = 0;

  private usage: SessionUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    hasUnpriced: false,
    hasEstimated: false,
    byModel: {},
  };
  private lastCtxTokens = 0; // current context size = last assistant turn's prompt
  private lastModel: string | null = null;
  // One assistant API message spans several JSONL lines (one per content block),
  // and every one of those lines repeats the SAME usage object. Bill each
  // message.id only once so tokens/cost aren't multiplied by the block count.
  private seenUsageIds = new Set<string>();
  // The newest turn-killing API error (limit hit, auth expiry, …) and whether the
  // session's last word was that error — i.e. the turn DIED on it.
  private lastError: { text: string; ts: string | null } | null = null;
  private lastAssistantWasError = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private reset(): void {
    const fresh = new TranscriptParser(this.filePath) as any;
    for (const k of Object.keys(fresh)) if (k !== 'filePath') (this as any)[k] = fresh[k];
  }

  /** Consume whatever the file gained since the last call; return the session. */
  parse(): FullSession {
    const stat = fs.statSync(this.filePath);
    if (stat.size < this.offset) this.reset(); // truncated or replaced — start over
    if (stat.size > this.offset) {
      const len = stat.size - this.offset;
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(this.filePath, 'r');
      try {
        fs.readSync(fd, buf, 0, len, this.offset);
      } finally {
        fs.closeSync(fd);
      }
      this.offset = stat.size;
      const chunk = this.carry ? Buffer.concat([this.carry, buf]) : buf;
      const lastNL = chunk.lastIndexOf(0x0a);
      if (lastNL === -1) {
        this.carry = chunk;
      } else {
        this.carry = lastNL + 1 < chunk.length ? chunk.subarray(lastNL + 1) : null;
        for (const line of chunk.subarray(0, lastNL + 1).toString('utf8').split(/\r?\n/)) {
          if (line.trim()) this.ingestLine(line);
        }
      }
      // A finished final line that simply lacks its newline yet: consume it now so
      // a transcript that ends without a trailing \n still parses completely.
      if (this.carry) {
        const tail = this.carry.toString('utf8');
        try {
          JSON.parse(tail);
          this.ingestLine(tail);
          this.carry = null;
        } catch {
          /* genuinely torn — wait for the rest */
        }
      }
    }
    return this.finalize(stat);
  }

  private ingestLine(line: string): void {
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }

    const ts: string | null = o.timestamp || null;
    if (ts) {
      if (!this.createdAt) this.createdAt = ts;
      this.updatedAt = ts;
    }
    if (o.cwd && !this.cwd) this.cwd = o.cwd;
    if (o.gitBranch != null && this.gitBranch == null) this.gitBranch = o.gitBranch;
    if (o.version && !this.version) this.version = o.version;
    if (o.type === 'ai-title' && o.aiTitle) this.title = o.aiTitle;

    const msg = o.message;
    // Model + effort describe what the session runs NOW, so the newest turn wins:
    // a mid-session model/effort switch would otherwise be invisible behind whatever
    // the session happened to start on. Sub-agent (sidechain) turns can run a
    // different model/effort than the session itself, so they don't count; neither do
    // synthetic API-error lines (model "<synthetic>", no effort).
    if (o.type === 'assistant' && !o.isSidechain && !o.isApiErrorMessage) {
      if (msg?.model && msg.model !== '<synthetic>') this.model = msg.model;
      if (typeof o.effort === 'string' && o.effort) this.effort = o.effort;
    }

    if (o.type === 'assistant' && msg) {
      // Count usage once per API message, and never for synthetic/API-error lines:
      // those carry an all-zero usage with model "<synthetic>", which would wipe the
      // context gauge to 0 and pollute byModel if summed like a real turn.
      const usageId: string | undefined = msg.id;
      const countable =
        !!msg.usage &&
        msg.model !== '<synthetic>' &&
        !o.isApiErrorMessage &&
        (!usageId || !this.seenUsageIds.has(usageId));
      if (countable) {
        if (usageId) this.seenUsageIds.add(usageId);
        const d = priceUsage(msg.model, msg.usage as RawUsage);
        const usage = this.usage;
        usage.inputTokens += d.inputTokens;
        usage.outputTokens += d.outputTokens;
        usage.cacheReadTokens += d.cacheReadTokens;
        usage.cacheWriteTokens += d.cacheWrite5mTokens + d.cacheWrite1hTokens;
        usage.costUsd += d.costUsd;
        if (!d.priced && (d.inputTokens || d.outputTokens)) usage.hasUnpriced = true;
        if (d.estimated) usage.hasEstimated = true;
        // Current context = the prompt the last turn actually saw. Read the message's
        // OWN top-level usage (which reflects the final iteration on a model-fallback
        // turn), NOT the summed-across-iterations delta `d` used for cost — otherwise
        // a fallback turn's context could exceed the window.
        const cu = msg.usage as RawUsage;
        this.lastCtxTokens =
          (cu.input_tokens || 0) +
          (cu.cache_read_input_tokens || 0) +
          (cu.cache_creation?.ephemeral_5m_input_tokens ?? cu.cache_creation_input_tokens ?? 0) +
          (cu.cache_creation?.ephemeral_1h_input_tokens ?? 0);
        this.lastModel = msg.model || this.lastModel;
        const mkey = msg.model || 'unknown';
        const tokens = d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheWrite5mTokens + d.cacheWrite1hTokens;
        const bm = (usage.byModel[mkey] ||= { tokens: 0, costUsd: 0 });
        bm.tokens += tokens;
        bm.costUsd += d.costUsd;
      }
    }

    if (o.type === 'assistant' && msg && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b.type === 'thinking') {
          const t = (b.thinking || '').trim();
          if (!t) {
            // block exists but carries only an encrypted signature — reasoning is redacted
            if (b.signature) this.reasoningRedacted++;
            continue;
          }
          this.events.push(base('reasoning', o, ts, this.seq++, { text: t, model: msg.model }));
          this.reasoning++;
          this.lastAssistantWasError = false;
        } else if (b.type === 'text') {
          const t = (b.text || '').trim();
          if (!t) continue;
          // A synthetic API-error line (auth expiry, rate limit, network) carries
          // its message as ordinary text — mark it so the UI can flag it and it
          // counts as an error, not as model prose.
          const apiError = o.isApiErrorMessage === true;
          this.events.push(base('assistant_text', o, ts, this.seq++, { text: t, model: msg.model, apiError }));
          if (apiError) {
            this.errors++;
            // Remember what killed the turn (limit hit, auth expiry, …) so the UI can
            // say WHY a session stopped instead of leaving a silent halt.
            this.lastError = { text: t.slice(0, 200), ts };
            this.lastAssistantWasError = true;
          } else {
            this.assistantText++;
            this.lastAssistantWasError = false;
          }
        } else if (b.type === 'fallback') {
          // Mid-session capacity fallback to another model — surface it so later
          // turns on a different model aren't unexplained.
          this.events.push(
            base('assistant_text', o, ts, this.seq++, {
              text: `[model fallback: ${b.from?.model ?? '?'} → ${b.to?.model ?? '?'}]`,
              model: msg.model,
            }),
          );
        } else if (b.type === 'tool_use') {
          const { target, targetKind } = summarizeTool(b.name, b.input);
          this.lastAssistantWasError = false;
          if ((b.name === 'Agent' || b.name === 'Task') && b.id) {
            this.agentsByToolUse.set(b.id, {
              agentId: null,
              toolUseId: b.id,
              description: String(b.input?.description || b.input?.subagent_type || 'sub-agent'),
              agentType: b.input?.subagent_type ? String(b.input.subagent_type) : null,
              // The dispatch itself records this; the Agent tool defaults to background,
              // so only an explicit false makes it a blocking (foreground) run.
              background: b.input?.run_in_background !== false,
              dispatchedAt: ts,
              endedAt: null,
              status: 'running',
              orphaned: false,
            });
          }
          this.events.push(
            base('tool_call', o, ts, this.seq++, {
              tool: b.name,
              target,
              targetKind,
              input: b.input,
              toolUseId: b.id,
              model: msg.model,
            }),
          );
          this.toolCalls++;
          this.byTool[b.name] = (this.byTool[b.name] || 0) + 1;
          const p = b.input?.file_path || b.input?.notebook_path;
          if (p && ['Read', 'Edit', 'Write', 'NotebookEdit'].includes(b.name)) {
            const op = b.name === 'Read' ? 'read' : b.name === 'Write' ? 'write' : 'edit';
            const f = (this.files[p] ||= { path: p, ops: new Set(), count: 0 });
            f.ops.add(op);
            f.count++;
          }
        }
      }
    } else if (o.type === 'user' && msg) {
      const content = msg.content;
      if (Array.isArray(content)) {
        // A user prompt can be text, an image (pasted screenshot), or both. Gather
        // the prompt parts and emit ONE event so an image-only prompt still appears
        // in the map instead of vanishing. tool_result blocks are separate.
        const promptParts: string[] = [];
        for (const b of content) {
          if (b.type === 'tool_result') {
            const txt = resultText(b.content);
            const agent = b.tool_use_id ? this.agentsByToolUse.get(b.tool_use_id) : undefined;
            if (agent) {
              // Both dispatch styles name the agent, so grab the id either way — it's
              // what later notifications are keyed on. A foreground run's result IS
              // the finished report, so it lands complete right here.
              const m = /agentId:\s*([A-Za-z0-9_-]+)/.exec(txt);
              if (m) {
                agent.agentId = m[1];
                this.agentsById.set(m[1], agent);
              }
              if (!agent.background) {
                agent.status = b.is_error ? 'failed' : 'completed';
                agent.endedAt = ts;
              }
            }
            this.events.push(
              base('tool_result', o, ts, this.seq++, {
                forToolUseId: b.tool_use_id,
                ok: !b.is_error,
                preview: txt.slice(0, RESULT_PREVIEW_MAX),
                bytes: txt.length,
              }),
            );
            if (b.is_error) this.errors++;
          } else if (b.type === 'text') {
            promptParts.push(b.text || '');
          } else if (b.type === 'image') {
            promptParts.push('[image]');
          }
        }
        if (promptParts.length) this.pushPrompt(promptParts.join('\n'), o, ts);
      } else if (typeof content === 'string') {
        this.pushPrompt(content, o, ts);
      }
    }
  }

  private pushPrompt(text: string, o: any, ts: string | null): void {
    const t = (text || '').trim();
    if (!t) return;
    // <task-notification> closes the loop on background work. The same wrapper is
    // used for background shell commands, so only ids we dispatched as agents count.
    if (t.includes('<task-notification>')) {
      const nid = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(t)?.[1];
      const st = /<status>\s*([a-z_]+)\s*<\/status>/.exec(t)?.[1];
      const ag = nid ? this.agentsById.get(nid) : undefined;
      if (ag && (st === 'completed' || st === 'failed' || st === 'stopped' || st === 'killed')) {
        ag.status = st;
        ag.endedAt = ts;
        ag.orphaned = st === 'stopped' || st === 'killed';
      }
    }
    // Injected = generated by the Claude Code harness, not typed by the human.
    // isMeta is Claude Code's own synthetic flag; isCompactSummary /
    // isVisibleInTranscriptOnly mark the post-compaction continuation summary
    // (which must not become the session title); the prefix list catches wrapper
    // tags on lines that carry no flag.
    const injected =
      o.isMeta === true ||
      o.isCompactSummary === true ||
      o.isVisibleInTranscriptOnly === true ||
      INJECTED_PREFIXES.some((p) => t.startsWith(p));
    this.events.push(base('user_prompt', o, ts, this.seq++, { text: t, injected }));
    if (!injected) this.prompts++;
  }

  private finalize(stat: fs.Stats): FullSession {
    const id = path.basename(this.filePath).replace(/\.jsonl$/, '');
    // The fallback title must stay a fallback: computed per parse, never stored, so
    // a real ai-title (or the first prompt arriving later) always wins.
    let title = this.title;
    if (!title) {
      const firstPrompt = this.events.find((e) => e.kind === 'user_prompt' && !e.injected);
      title = firstPrompt?.text?.slice(0, 80) || id.slice(0, 8);
    }

    // Background agents with no notification either finished in-process (a completion
    // notice is only written when a LATER process finds one missing) or were killed
    // with the process. Their own transcript settles it — and settles it immediately,
    // instead of waiting for the session to be resumed.
    for (const a of this.agentsByToolUse.values()) {
      if (!a.background || a.status !== 'running' || !a.agentId) continue;
      const o = agentOutcome(this.filePath, a.agentId);
      if (o.outcome === 'completed') {
        a.status = 'completed';
        if (!a.endedAt && o.lastWriteMs) a.endedAt = new Date(o.lastWriteMs).toISOString();
      } else if (o.outcome === 'incomplete' && o.stale) {
        a.status = 'stopped';
        a.orphaned = true;
        if (!a.endedAt && o.lastWriteMs) a.endedAt = new Date(o.lastWriteMs).toISOString();
      }
    }

    this.usage.totalTokens =
      this.usage.inputTokens + this.usage.outputTokens + this.usage.cacheReadTokens + this.usage.cacheWriteTokens;

    const filesTouched: FileTouch[] = Object.values(this.files)
      .map((f) => ({ path: f.path, ops: [...f.ops], count: f.count }))
      .sort((a, b) => b.count - a.count);

    return {
      id,
      filePath: this.filePath,
      projectDir: path.basename(path.dirname(this.filePath)),
      title,
      cwd: this.cwd,
      gitBranch: this.gitBranch,
      version: this.version,
      model: this.model,
      effort: this.effort,
      agents: [...this.agentsByToolUse.values()],
      lastError: this.lastAssistantWasError ? this.lastError : null,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      counts: {
        prompts: this.prompts,
        assistantText: this.assistantText,
        reasoning: this.reasoning,
        reasoningRedacted: this.reasoningRedacted,
        toolCalls: this.toolCalls,
        errors: this.errors,
        byTool: this.byTool,
      },
      usage: this.usage,
      context: computeContext(this.lastCtxTokens, this.lastModel || this.model),
      events: this.events,
      filesTouched,
    };
  }
}

/** One-shot full parse (fresh state every call). Live tails should hold a
 *  TranscriptParser instead and call parse() per change — it reads only the
 *  appended bytes. */
export function parseSession(filePath: string): FullSession {
  return new TranscriptParser(filePath).parse();
}

/** Cheap summary (drops the events array) for the session list. */
export function summarize(s: FullSession): SessionSummary {
  const { events, filesTouched, ...summary } = s;
  return summary;
}

function base(
  kind: EventKind,
  o: any,
  ts: string | null,
  seq: number,
  extra: Partial<NormEvent>,
): NormEvent {
  return {
    seq,
    uuid: o.uuid ?? null,
    parentUuid: o.parentUuid ?? null,
    ts,
    isSidechain: !!o.isSidechain,
    kind,
    ...extra,
  };
}
