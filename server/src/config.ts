import os from 'node:os';
import path from 'node:path';

/**
 * Root that holds one folder per project, each containing <session-id>.jsonl transcripts.
 * Override with SESSIONS_ROOT to point the viewer at any machine/user.
 * Default is Claude Code's own transcript store: ~/.claude/projects
 */
export const SESSIONS_ROOT =
  process.env.SESSIONS_ROOT || path.join(os.homedir(), '.claude', 'projects');

export const PORT = Number(process.env.PORT || 3737);

/**
 * Interface to bind. Defaults to loopback so the RCE-capable endpoints are NOT
 * reachable from other devices on the network. For remote access, set HOST to the
 * Tailscale interface IP (never 0.0.0.0) so only the tailnet can reach it.
 */
export const HOST = process.env.HOST || '127.0.0.1';

/** Allowed browser origins (CORS). Arbitrary sites must not call this API. */
export const CORS_ORIGINS = (
  process.env.CORS_ORIGINS || 'http://localhost:5273,http://127.0.0.1:5273'
).split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Auth. `off` (default) = no gate, for local loopback dev. `tailscale` = require a
 * `Tailscale-User-Login` header whose value is in ALLOWED_LOGINS. That header is
 * injected by `tailscale serve` and STRIPPED from any client-supplied value by
 * Tailscale, so a remote caller can't forge it. Fails closed: if ALLOWED_LOGINS is
 * empty in tailscale mode, every request is denied.
 */
export const AUTH_MODE = (process.env.AUTH_MODE || 'off').toLowerCase();
export const ALLOWED_LOGINS = (process.env.ALLOWED_LOGINS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

/** Path to the Claude Code CLI used to launch new sessions. */
export const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';

/**
 * How long a `claude -p` turn may keep waiting on still-running background work
 * (sub-agents, background shell commands) after its reply is written, before the
 * CLI gives up and exits — killing that work with it. The CLI's own default is a
 * hard 10 minutes ("Background tasks still running after 600s; terminating"),
 * which is what silently killed every >10-minute background reviewer agent.
 * Default here: 60 minutes. 0 = wait indefinitely (the CLI's documented opt-out).
 */
/**
 * How many trailing events a LIVE (SSE) session snapshot carries. A 60+ MB session
 * serializes to ~8 MB of JSON; pushing that to the browser on every change is what
 * makes big live sessions feel slow. The live view only needs the tail — the full
 * list is still served by GET /api/sessions/:id. 0 = uncapped.
 */
export const SSE_EVENT_CAP = (() => {
  const n = Number(process.env.SSE_EVENT_CAP);
  return Number.isFinite(n) && n >= 0 ? n : 2000;
})();

/**
 * How many trailing events a plain GET /api/sessions/:id returns by default. The
 * biggest local transcript is >100 MB — serializing ALL of its events on open froze
 * both the server (stringify+gzip) and the browser (parse+render). Older pages are
 * one ?before=<seq> request away; 0 = uncapped.
 */
export const HTTP_EVENT_CAP = (() => {
  const n = Number(process.env.HTTP_EVENT_CAP);
  return Number.isFinite(n) && n >= 0 ? n : 5000;
})();

/**
 * How many parsed FULL sessions (parser + events) may stay in heap at once, beyond
 * the ones pinned by open live streams. Parsed events cost several times the file
 * size in JS objects, and the transcript store runs to hundreds of MB — keeping
 * every listed session fully parsed is what ate the machine's RAM. Summaries are
 * kept (and persisted) for everything; full events only for what's being looked at.
 */
export const FULL_CACHE_MAX = (() => {
  const n = Number(process.env.FULL_CACHE_MAX);
  return Number.isFinite(n) && n >= 1 ? n : 3;
})();

export const BG_WAIT_CEILING_MS = (() => {
  const n = Number(process.env.BG_WAIT_CEILING_MS);
  return Number.isFinite(n) && n >= 0 ? n : 3_600_000;
})();

/**
 * Where the viewer keeps its own data: per-session peer allowlists (session
 * collaboration) and the generated per-session MCP config files. Kept out of the
 * repo and out of the transcript store.
 */
export const DATA_DIR = process.env.CSV_DATA_DIR || path.join(os.homedir(), '.claude-session-viewer');

/**
 * Extra directories the New-Session cwd picker may browse. Only enforced when
 * AUTH_MODE !== 'off' (i.e. the server is exposed beyond loopback): in that mode
 * the browse endpoint is confined to home + the sessions root + these roots, so a
 * remote caller can't enumerate the whole filesystem. Loopback-only stays
 * unrestricted so the picker can reach any working directory on your own machine.
 */
export const BROWSE_ROOTS = (process.env.BROWSE_ROOTS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Claude Code encodes a session's working directory into its project folder name
 * by replacing every '/', '\' and ':' with '-'.  e.g.  C:\Users\simon -> C--Users-simon
 * We reproduce that so a launched session's transcript file is known up-front.
 */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[/\\:]/g, '-');
}
