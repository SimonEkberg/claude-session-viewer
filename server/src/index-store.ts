import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, FULL_CACHE_MAX, SESSIONS_ROOT } from './config.js';
import { TranscriptParser, summarize, type FullSession, type SessionSummary } from './transcript.js';
import { SummaryStore } from './summaries.js';

/**
 * Discovers <project>/<session-id>.jsonl files under SESSIONS_ROOT.
 *
 * Two tiers of cache, deliberately asymmetric:
 *  - SUMMARIES exist for every file, are tiny, and are persisted to disk keyed by
 *    (mtime, size) — so listing the whole store costs no transcript reads at all
 *    once warm, across restarts too.
 *  - FULL sessions (parser + parsed events) exist only for files someone is
 *    actually looking at: pinned by an open live stream, or among the most
 *    recently opened (LRU, FULL_CACHE_MAX). Parsed events cost several times the
 *    file size in JS objects; keeping every listed transcript fully parsed is
 *    what used to eat the whole machine's RAM.
 */

// Map insertion order doubles as LRU order (re-insert on touch).
const full = new Map<string, { mtimeMs: number; sizeBytes: number; parser: TranscriptParser; session: FullSession }>();
// file -> number of open live streams. Pinned files are never evicted.
const pins = new Map<string, number>();

const summaries = new SummaryStore(path.join(DATA_DIR, 'summaries.json'));

/** Keep a file's full parse in memory while a live stream is watching it. */
export function pinFile(file: string): void {
  pins.set(file, (pins.get(file) ?? 0) + 1);
}

export function unpinFile(file: string): void {
  const n = (pins.get(file) ?? 1) - 1;
  if (n <= 0) pins.delete(file);
  else pins.set(file, n);
  evict();
}

function evict(): void {
  let over = full.size - FULL_CACHE_MAX;
  if (over <= 0) return;
  for (const key of full.keys()) {
    if (over <= 0) break;
    if (pins.has(key)) continue; // being watched — events must stay
    full.delete(key);
    over--;
  }
}

export interface ProjectInfo {
  dir: string;
  cwdGuess: string;
  sessionCount: number;
}

function listTranscriptFiles(): string[] {
  if (!fs.existsSync(SESSIONS_ROOT)) return [];
  const out: string[] = [];
  for (const projectDir of fs.readdirSync(SESSIONS_ROOT)) {
    const fullDir = path.join(SESSIONS_ROOT, projectDir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    // Note: only files directly in the project dir — <project>/archive/ is where
    // archived transcripts live, and subdirectories are naturally skipped here.
    for (const f of fs.readdirSync(fullDir)) {
      if (f.endsWith('.jsonl')) out.push(path.join(fullDir, f));
    }
  }
  return out;
}

export function getSession(id: string): FullSession | null {
  const file = findFile(id);
  if (!file) return null;
  return loadFile(file);
}

/** Full parse (events included). Enters the LRU; keeps the summary store fresh. */
export function loadFile(file: string): FullSession {
  const stat = fs.statSync(file);
  const hit = full.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.sizeBytes === stat.size) {
    full.delete(file); // LRU bump
    full.set(file, hit);
    return hit.session;
  }
  // Reuse the existing parser when we have one — parse() reads only the appended
  // bytes (and resets itself if the file shrank or was replaced).
  const parser = hit?.parser ?? new TranscriptParser(file);
  const session = parser.parse();
  full.delete(file);
  full.set(file, { mtimeMs: stat.mtimeMs, sizeBytes: stat.size, parser, session });
  summaries.put(file, stat, summarize(session));
  evict();
  return session;
}

/**
 * Cheap summary for the session list. Resolution order: live full parse → persisted
 * summary → parse. A cold file (not touched in a while) is parsed ONCE and only its
 * summary is kept — the events are dropped on the floor; a recently-written file is
 * routed through the full LRU instead, because it will change again in a moment and
 * the incremental parser makes the next refresh nearly free.
 */
function summaryFor(file: string): SessionSummary | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }

  const hit = full.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.sizeBytes === stat.size) return summarize(hit.session);

  const cached = summaries.get(file, { mtimeMs: stat.mtimeMs, size: stat.size });
  if (cached) return cached;

  const likelyLive = hit != null || Date.now() - stat.mtimeMs < 10 * 60_000;
  if (likelyLive) return summarize(loadFile(file));

  // Cold file: one-shot parse, keep only the summary.
  const summary = summarize(new TranscriptParser(file).parse());
  summaries.put(file, { mtimeMs: stat.mtimeMs, size: stat.size }, summary);
  return summary;
}

export function findFile(id: string): string | null {
  const wanted = `${id}.jsonl`;
  // Fast path: a previously-parsed file — but verify it still exists. If it was
  // deleted or moved outside this tool, drop the stale cache entry and fall
  // through, so callers get a clean null → 404 instead of a later ENOENT → 500.
  for (const file of full.keys()) {
    if (path.basename(file) === wanted) {
      if (fs.existsSync(file)) return file;
      full.delete(file);
    }
  }
  for (const file of listTranscriptFiles()) {
    if (path.basename(file) === wanted) return file;
  }
  return null;
}

export function listSessions(projectDir?: string): SessionSummary[] {
  const files = listTranscriptFiles().filter(
    (f) => !projectDir || path.basename(path.dirname(f)) === projectDir,
  );
  const result: SessionSummary[] = [];
  for (const f of files) {
    try {
      const s = summaryFor(f);
      if (s) result.push(s);
    } catch {
      /* unreadable/corrupt file — skip it rather than failing the whole list */
    }
  }
  return result.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Deletes a session's transcript (and its companion <id>/ dir if present). Safe by
 * construction: we never build a path from the raw id — we resolve it via findFile
 * (which only matches real files under SESSIONS_ROOT), then re-check containment
 * before any rm. Throws {code} on not-found / out-of-root.
 */
export function deleteSession(id: string): { deleted: string[] } {
  const file = findFile(id);
  if (!file) throw Object.assign(new Error('session not found'), { code: 404 });

  const root = path.resolve(SESSIONS_ROOT) + path.sep;
  const resolved = path.resolve(file);
  if (!resolved.startsWith(root)) {
    throw Object.assign(new Error('refusing to delete outside the sessions root'), { code: 400 });
  }

  const deleted: string[] = [];
  fs.rmSync(resolved, { force: true });
  full.delete(file);
  summaries.delete(file);
  deleted.push(resolved);

  // Some sessions have a companion "<id>/" directory next to the .jsonl.
  const dir = path.resolve(path.join(path.dirname(resolved), id));
  if (dir.startsWith(root) && fs.existsSync(dir)) {
    try {
      if (fs.statSync(dir).isDirectory()) {
        fs.rmSync(dir, { recursive: true, force: true });
        deleted.push(dir);
      }
    } catch {
      /* ignore companion-dir failures */
    }
  }
  return { deleted };
}

/**
 * Move one transcript (and its companion dir) into <project>/archive/ — testable
 * core that takes explicit paths; route-level checks live in archiveSession.
 */
export function archiveFile(file: string, id: string): { archived: string } {
  const dir = path.join(path.dirname(file), 'archive');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(file));
  fs.renameSync(file, dest);

  const companion = path.join(path.dirname(file), id);
  try {
    if (fs.existsSync(companion) && fs.statSync(companion).isDirectory()) {
      fs.renameSync(companion, path.join(dir, id));
    }
  } catch {
    /* companion move is best-effort — the transcript is what matters */
  }
  return { archived: dest };
}

/**
 * Archive = move the transcript into the project's archive/ subfolder, which the
 * scanner skips. Reversible by hand (move the file back up); nothing is deleted.
 * This is how a finished 100+ MB session stops costing list time and heap forever.
 */
export function archiveSession(id: string): { archived: string } {
  const file = findFile(id);
  if (!file) throw Object.assign(new Error('session not found'), { code: 404 });

  const root = path.resolve(SESSIONS_ROOT) + path.sep;
  if (!path.resolve(file).startsWith(root)) {
    throw Object.assign(new Error('refusing to move outside the sessions root'), { code: 400 });
  }

  const result = archiveFile(file, id);
  full.delete(file);
  summaries.delete(file);
  return result;
}

// projectSlug is lossy (it replaces '/', '\' and ':' all with '-'), so a project
// folder name can't be reliably turned back into a real path — any directory that
// genuinely contains '-' gets mangled. Every session in one project folder shares
// the same cwd (the folder name is derived from it), so we read the REAL cwd out of
// one transcript instead. Cached by that file's mtime so it costs ~nothing per call.
const projectCwdCache = new Map<string, { mtimeMs: number; cwd: string | null }>();

/** Best-effort inverse of projectSlug — only correct for paths without a real '-'. */
function slugToPath(dir: string): string {
  return dir.replace(/^([A-Za-z])-/, '$1:\\').replace(/-/g, '\\');
}

/** The cwd recorded in a transcript's first lines (Claude Code stamps it per line). */
function sampleCwd(file: string): string | null {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  const hit = projectCwdCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.cwd;

  let cwd: string | null = null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(65536); // the cwd is on the first line(s); no need to read the whole file
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      for (const line of buf.toString('utf8', 0, n).split('\n')) {
        if (!line.trim()) continue;
        try {
          const o = JSON.parse(line);
          if (typeof o.cwd === 'string' && o.cwd) {
            cwd = o.cwd;
            break;
          }
        } catch {
          /* a truncated final line in the chunk — earlier lines already tried */
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* unreadable — fall back to the slug */
  }
  projectCwdCache.set(file, { mtimeMs, cwd });
  return cwd;
}

export function listProjects(): ProjectInfo[] {
  // One sample transcript per project is enough to recover its real cwd.
  const info = new Map<string, { count: number; sample: string }>();
  for (const f of listTranscriptFiles()) {
    const dir = path.basename(path.dirname(f));
    const e = info.get(dir);
    if (e) e.count++;
    else info.set(dir, { count: 1, sample: f });
  }
  return [...info.entries()]
    .map(([dir, e]) => ({
      dir,
      cwdGuess: sampleCwd(e.sample) || slugToPath(dir),
      sessionCount: e.count,
    }))
    .sort((a, b) => b.sessionCount - a.sessionCount);
}
