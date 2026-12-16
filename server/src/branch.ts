import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

/**
 * Rewind & fork — the "git for sessions" pair.
 *
 * Both operations cut a transcript at a USER PROMPT boundary (the start of the
 * JSONL line that carries the prompt). That boundary is always clean: everything
 * before it is complete turns (the previous prompt's full reply), so the CLI can
 * resume the remainder exactly as if the later turns never happened.
 *
 *  - trim: truncate the session's own file at the cut. Destructive by intent (the
 *    point is to un-poison the context), but never lossy: the removed tail is
 *    saved to DATA_DIR/trims/<id>.<timestamp>.jsonl first.
 *  - fork: copy everything BEFORE the cut into a new session file (fresh id,
 *    sessionId rewritten on every line) in the same project dir, so `claude
 *    --resume <new-id>` just works. The original is untouched. The parent/child
 *    link is recorded in DATA_DIR/forks.json so the UI can show the lineage.
 */

export interface ForkRef {
  id: string; // the other session (parent for forkedFrom, child for forks[])
  promptExcerpt: string; // the prompt the cut was made at (NOT included in the fork)
  ts: string;
}

export interface Lineage {
  forkedFrom: ForkRef | null;
  forks: ForkRef[];
}

interface ForkMeta {
  parentId: string;
  promptExcerpt: string;
  ts: string;
}

const LINKS_FILE = path.join(DATA_DIR, 'forks.json');

// forks.json is read on every session-list/snapshot request — cache it by mtime.
let linksCache: { mtimeMs: number; links: Record<string, ForkMeta> } | null = null;

function readLinks(): Record<string, ForkMeta> {
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(LINKS_FILE).mtimeMs;
  } catch {
    return {};
  }
  if (linksCache && linksCache.mtimeMs === mtimeMs) return linksCache.links;
  try {
    const links = JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8')) as Record<string, ForkMeta>;
    linksCache = { mtimeMs, links };
    return links;
  } catch {
    return {};
  }
}

function writeLinks(links: Record<string, ForkMeta>): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(LINKS_FILE, JSON.stringify(links, null, 2));
  linksCache = null;
}

/** Lineage of one session. Pass `links` when mapping a whole list (one read). */
export function lineageFor(id: string, links: Record<string, ForkMeta> = readLinks()): Lineage {
  const own = links[id];
  const forks: ForkRef[] = [];
  for (const [childId, meta] of Object.entries(links)) {
    if (meta.parentId === id) forks.push({ id: childId, promptExcerpt: meta.promptExcerpt, ts: meta.ts });
  }
  forks.sort((a, b) => a.ts.localeCompare(b.ts));
  return {
    forkedFrom: own ? { id: own.parentId, promptExcerpt: own.promptExcerpt, ts: own.ts } : null,
    forks,
  };
}

/** One links read for a whole session list. */
export function allLinks(): Record<string, ForkMeta> {
  return readLinks();
}

/** Drop a deleted session's own fork link (children keep theirs — history is theirs). */
export function removeForkLink(id: string): boolean {
  const links = readLinks();
  if (!(id in links)) return false;
  const next = { ...links };
  delete next[id];
  writeLinks(next);
  return true;
}

/** First text of a user message — the excerpt the lineage UI shows. */
function promptExcerpt(o: any, max = 140): string {
  const c = o?.message?.content;
  let text = '';
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    for (const b of c) {
      if (b?.type === 'text' && b.text) {
        text = b.text;
        break;
      }
    }
  }
  return text.trim().replace(/\s+/g, ' ').slice(0, max);
}

interface CutInfo {
  offset: number; // byte offset where the prompt's line starts
  promptExcerpt: string;
  hasContentBefore: boolean; // a real user/assistant entry precedes the cut
}

/**
 * Find the byte offset of the JSONL line whose uuid matches — the prompt the user
 * picked in the decision map. Scans line by line (a one-off operation, so the
 * whole-file parse cost is fine) and remembers whether any conversational entry
 * precedes the cut, so callers can refuse a cut that would empty the session.
 */
export function findCut(file: string, uuid: string): CutInfo | null {
  const buf = fs.readFileSync(file);
  let lineStart = 0;
  let hasContentBefore = false;
  while (lineStart < buf.length) {
    let nl = buf.indexOf(0x0a, lineStart);
    if (nl === -1) nl = buf.length;
    const line = buf.toString('utf8', lineStart, nl).trim();
    if (line) {
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        o = null;
      }
      if (o) {
        if (o.uuid === uuid && o.type === 'user') {
          return { offset: lineStart, promptExcerpt: promptExcerpt(o), hasContentBefore };
        }
        if (o.type === 'user' || o.type === 'assistant') hasContentBefore = true;
      }
    }
    lineStart = nl + 1;
  }
  return null;
}

function cutOrThrow(file: string, uuid: string): CutInfo {
  const cut = findCut(file, uuid);
  if (!cut) throw Object.assign(new Error('prompt not found in this transcript'), { code: 404 });
  if (cut.offset === 0 || !cut.hasContentBefore) {
    throw Object.assign(
      new Error('that is the first prompt — cutting there leaves no session; delete the session instead'),
      { code: 400 },
    );
  }
  return cut;
}

/**
 * Rewind: delete the chosen prompt and everything after it from the transcript.
 * The removed tail is backed up first, so a wrong rewind is recoverable by hand
 * (append the backup file's contents back onto the transcript).
 */
export function trimSession(file: string, id: string, uuid: string): { removedBytes: number; backup: string; promptExcerpt: string } {
  const cut = cutOrThrow(file, uuid);
  const size = fs.statSync(file).size;

  const backupDir = path.join(DATA_DIR, 'trims');
  fs.mkdirSync(backupDir, { recursive: true });
  const backup = path.join(backupDir, `${id}.${Date.now()}.jsonl`);
  const fd = fs.openSync(file, 'r');
  try {
    const tail = Buffer.alloc(size - cut.offset);
    fs.readSync(fd, tail, 0, tail.length, cut.offset);
    fs.writeFileSync(backup, tail);
  } finally {
    fs.closeSync(fd);
  }

  fs.truncateSync(file, cut.offset);
  return { removedBytes: size - cut.offset, backup, promptExcerpt: cut.promptExcerpt };
}

/**
 * Fork: a new session whose transcript is everything BEFORE the chosen prompt,
 * with sessionId rewritten line by line so the CLI treats it as its own session.
 * Returns the new id + file; the caller records nothing else — the lineage link
 * is written here.
 */
export function forkSession(file: string, id: string, uuid: string): { id: string; filePath: string; promptExcerpt: string } {
  const cut = cutOrThrow(file, uuid);
  const newId = crypto.randomUUID();

  const prefix = Buffer.alloc(cut.offset);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, prefix, 0, cut.offset, 0);
  } finally {
    fs.closeSync(fd);
  }

  const out: string[] = [];
  for (const line of prefix.toString('utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t);
      if (typeof o.sessionId === 'string') o.sessionId = newId;
      out.push(JSON.stringify(o));
    } catch {
      out.push(t); // keep an unparseable line verbatim rather than dropping history
    }
  }
  const filePath = path.join(path.dirname(file), `${newId}.jsonl`);
  fs.writeFileSync(filePath, out.join('\n') + '\n');

  const links = { ...readLinks() };
  links[newId] = { parentId: id, promptExcerpt: cut.promptExcerpt, ts: new Date().toISOString() };
  writeLinks(links);

  return { id: newId, filePath, promptExcerpt: cut.promptExcerpt };
}
