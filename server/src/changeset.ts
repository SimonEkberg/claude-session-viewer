import type { NormEvent } from './transcript.js';

/**
 * Server-side port of the session changeset (from web/src/diff.ts, which remains
 * the source for the per-file DiffDialog). Computing this on the server means the
 * Changeset tab downloads a few hundred KB of diffs instead of the ENTIRE event
 * list of a 100+ MB session — the single worst payload the app used to ship.
 */

export type DiffLine = { type: 'ctx' | 'add' | 'del'; text: string };

/** Minimal line-level diff (LCS), size-capped so pathological input can't spin. */
export function lineDiff(a: string, b: string): DiffLine[] {
  const A = a.length ? a.split('\n') : [];
  const B = b.length ? b.split('\n') : [];
  const n = A.length;
  const m = B.length;

  if (n === 0) return B.map((text) => ({ type: 'add' as const, text }));
  if (m === 0) return A.map((text) => ({ type: 'del' as const, text }));
  if (n * m > 4_000_000) {
    // too large for the O(n·m) table — fall back to a coarse replace-all view
    return [...A.map((text) => ({ type: 'del' as const, text })), ...B.map((text) => ({ type: 'add' as const, text }))];
  }

  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      out.push({ type: 'ctx', text: A[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: A[i] });
      i++;
    } else {
      out.push({ type: 'add', text: B[j] });
      j++;
    }
  }
  while (i < n) out.push({ type: 'del', text: A[i++] });
  while (j < m) out.push({ type: 'add', text: B[j++] });
  return out;
}

export interface ChangeOp {
  kind: 'write' | 'edit';
  seq: number;
  ts: string | null;
  /** For edits: the exact fragment, so edit-only files can still show real diffs. */
  before?: string;
  after?: string;
  /** Nearest preceding stated rationale (reasoning or "Claude says"), if any. */
  why?: { seq: number; text: string };
}

export interface ChangesetEntry {
  path: string;
  ops: ChangeOp[];
  /** First op was a Write with no earlier in-session content: born in this session. */
  isNewFile: boolean;
  /**
   * True when the session only ever EDITED the file: we know the exact fragments it
   * changed but never the whole file, so an honest view shows the edits one by one
   * instead of pretending to a full before/after.
   */
  fragmentsOnly: boolean;
  /** Cumulative diff, first known content → final content (empty for fragmentsOnly). */
  diff: DiffLine[];
}

/** Nearest preceding reasoning/assistant_text before `seq` — the stated "why". */
function whyFor(events: NormEvent[], idx: number): { seq: number; text: string } | undefined {
  for (let i = idx - 1, steps = 0; i >= 0 && steps < 60; i--, steps++) {
    const e = events[i];
    if (e.kind === 'user_prompt' && !e.injected) return undefined; // crossed into the previous turn
    if ((e.kind === 'reasoning' || e.kind === 'assistant_text') && e.text && !e.apiError) {
      const text = e.text.replace(/\s+/g, ' ').trim();
      if (text) return { seq: e.seq, text: text.length > 300 ? text.slice(0, 300) + '…' : text };
    }
  }
  return undefined;
}

/**
 * The session's changes as one reviewable changeset: for every file touched by
 * Write/Edit, the op list (each with its stated rationale) and a CUMULATIVE diff of
 * first-known → final content. Files the session only edited are fragmentsOnly.
 */
export function sessionChangeset(events: NormEvent[]): ChangesetEntry[] {
  const current = new Map<string, string>(); // running in-session content per path
  const acc = new Map<
    string,
    { ops: ChangeOp[]; first: string | null; sawWrite: boolean; isNewFile: boolean }
  >();

  events.forEach((e, idx) => {
    if (e.kind !== 'tool_call') return;
    const inp = e.input as any;
    const p: string | undefined = inp?.file_path;
    if (!p || (e.tool !== 'Write' && e.tool !== 'Edit')) return;

    const entry = acc.get(p) ?? { ops: [], first: null, sawWrite: false, isNewFile: false };
    const op: ChangeOp = {
      kind: e.tool === 'Write' ? 'write' : 'edit',
      seq: e.seq,
      ts: e.ts ?? null,
      why: whyFor(events, idx),
    };
    if (e.tool === 'Edit') {
      op.before = String(inp.old_string ?? '');
      op.after = String(inp.new_string ?? '');
    }
    entry.ops.push(op);

    if (e.tool === 'Write') {
      const before = current.get(p);
      if (!entry.sawWrite) {
        entry.sawWrite = true;
        if (entry.first === null) {
          // First time we know full content. If nothing preceded it, the file is new
          // (or wholly replaced) in this session — baseline is empty.
          entry.first = before ?? '';
          entry.isNewFile = before === undefined && entry.ops.length === 1;
        }
      }
      current.set(p, String(inp.content ?? ''));
    } else {
      const before = current.get(p);
      const oldS = String(inp.old_string ?? '');
      const newS = String(inp.new_string ?? '');
      if (before !== undefined) {
        // NOT before.replace(oldS, newS): String.replace interprets $-patterns in
        // the replacement ($&, $$, $') even with a string search, which would
        // corrupt any new_string containing them. Splice the exact text instead.
        let updated: string;
        if (inp.replace_all) updated = before.split(oldS).join(newS);
        else {
          const i = before.indexOf(oldS);
          updated = i < 0 ? before : before.slice(0, i) + newS + before.slice(i + oldS.length);
        }
        current.set(p, updated);
      }
    }
    acc.set(p, entry);
  });

  return [...acc.entries()].map(([path, a]) => {
    const final = current.get(path);
    const fragmentsOnly = !a.sawWrite || final === undefined;
    return {
      path,
      ops: a.ops,
      isNewFile: a.isNewFile,
      fragmentsOnly,
      diff: fragmentsOnly ? [] : lineDiff(a.first ?? '', final ?? ''),
    };
  });
}
