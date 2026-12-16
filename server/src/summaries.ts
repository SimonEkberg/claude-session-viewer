import fs from 'node:fs';
import path from 'node:path';
import type { SessionSummary } from './transcript.js';

/**
 * Persisted per-file session summaries, keyed by (mtime, size).
 *
 * Listing sessions used to fully parse every transcript — ~900 MB of JSONL on this
 * machine — on the first sidebar load after every server start, and keep all of the
 * parsed events in heap forever. Summaries are tiny (a few KB each), so they are
 * kept for every file and written to disk: a restart lists the whole store without
 * reading a single transcript whose (mtime, size) hasn't changed.
 *
 * The store is a cache, never a source of truth: any mismatch (stale key, schema
 * version bump, corrupt file) simply falls back to re-parsing the transcript.
 */

// Bump when SessionSummary's shape changes so stale snapshots re-parse.
const SUMMARY_VERSION = 1;

interface Entry {
  mtimeMs: number;
  sizeBytes: number;
  summary: SessionSummary;
}

export class SummaryStore {
  private map: Map<string, Entry> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(private readonly storePath: string) {}

  private load(): Map<string, Entry> {
    if (this.map) return this.map;
    this.map = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (raw?.v === SUMMARY_VERSION && raw.entries && typeof raw.entries === 'object') {
        for (const [file, e] of Object.entries(raw.entries as Record<string, Entry>)) {
          if (e && typeof e.mtimeMs === 'number' && typeof e.sizeBytes === 'number' && e.summary) {
            this.map.set(file, e);
          }
        }
      }
    } catch {
      /* missing or corrupt — start empty, it refills from parses */
    }
    return this.map;
  }

  /** The stored summary, if it still matches the file's current stat. */
  get(file: string, stat: { mtimeMs: number; size: number }): SessionSummary | null {
    const e = this.load().get(file);
    if (!e) return null;
    if (e.mtimeMs !== stat.mtimeMs || e.sizeBytes !== stat.size) return null;
    return e.summary;
  }

  put(file: string, stat: { mtimeMs: number; size: number }, summary: SessionSummary): void {
    this.load().set(file, { mtimeMs: stat.mtimeMs, sizeBytes: stat.size, summary });
    this.scheduleSave();
  }

  delete(file: string): void {
    if (this.load().delete(file)) this.scheduleSave();
  }

  // Writes are debounced (live sessions update their summary every tick) and atomic
  // (tmp + rename), so a crash mid-write can never leave a truncated store behind.
  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 1500);
    // Never keep the process alive just to persist a cache.
    this.saveTimer.unref?.();
  }

  /** Write immediately (used by tests; the debounced path calls it too). */
  flush(): void {
    if (!this.dirty || !this.map) return;
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const entries: Record<string, Entry> = {};
      for (const [k, v] of this.map) entries[k] = v;
      const tmp = this.storePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ v: SUMMARY_VERSION, entries }));
      fs.renameSync(tmp, this.storePath);
    } catch {
      /* a failed cache write is survivable — next parse repopulates */
    }
  }
}
