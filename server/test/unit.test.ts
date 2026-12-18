import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { priceUsage, rateFor, cacheReadMultFor } from '../src/pricing.js';
import { contextWindowFor } from '../src/context.js';
import { validateModelMode } from '../src/launch.js';
import { parseSession } from '../src/transcript.js';
import { agentOutcome } from '../src/subagents.js';
import { getQueued, setQueued, clearQueued, queuedCount } from '../src/queue.js';

// ─────────────────────────────── pricing ────────────────────────────────────────

describe('pricing', () => {
  test('exact rate for a known model, standard cache-read multiplier', () => {
    const d = priceUsage('claude-opus-5', {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 1_000,
    });
    // (100·$5 + 50·$25 + 1000·$5·0.1) / 1M
    assert.equal(d.priced, true);
    assert.equal(d.estimated, false);
    assert.ok(Math.abs(d.costUsd - (100 * 5 + 50 * 25 + 1000 * 5 * 0.1) / 1e6) < 1e-12);
  });

  test('per-model cache-read rates: Fable 5.1 reads at 2.5%, Opus 5.5 at 5%', () => {
    assert.equal(cacheReadMultFor('claude-fable-5-1'), 0.025);
    assert.equal(cacheReadMultFor('claude-opus-5-5'), 0.05);
    assert.equal(cacheReadMultFor('claude-opus-5'), 0.1);
    const d = priceUsage('claude-fable-5-1', { cache_read_input_tokens: 1_000_000 });
    assert.ok(Math.abs(d.costUsd - 10 * 0.025) < 1e-9); // $10/MTok input · 2.5%
  });

  test('unknown model ids are priced by tier and flagged estimated', () => {
    const r = rateFor('claude-opus-9-9');
    assert.ok(r);
    assert.equal(r!.estimated, true);
    assert.deepEqual(r!.rate, { input: 4, output: 20 }); // newest opus tier
  });

  test('<synthetic> has no price at all', () => {
    const d = priceUsage('<synthetic>', { input_tokens: 10, output_tokens: 10 });
    assert.equal(d.priced, false);
    assert.equal(d.costUsd, 0);
  });

  test('model-fallback turns price each iteration by its own model', () => {
    const d = priceUsage('claude-opus-5', {
      input_tokens: 999_999, // top-level must be ignored when iterations exist
      iterations: [
        { model: 'claude-opus-5', input_tokens: 1_000_000 }, // $5
        { model: 'claude-haiku-4-5', output_tokens: 1_000_000 }, // $5
      ],
    });
    assert.ok(Math.abs(d.costUsd - 10) < 1e-9);
    assert.equal(d.inputTokens, 1_000_000);
  });
});

// ─────────────────────────────── context windows ────────────────────────────────

describe('context windows', () => {
  test('Haiku 5.5 is the first 1M haiku; Haiku 4.5 stays 200K', () => {
    assert.equal(contextWindowFor('claude-haiku-5-5'), 1_000_000);
    assert.equal(contextWindowFor('claude-haiku-4-5'), 200_000);
  });
  test('family fallbacks for unknown ids', () => {
    assert.equal(contextWindowFor('claude-opus-9'), 1_000_000);
    assert.equal(contextWindowFor('claude-haiku-9'), 200_000); // conservative
    assert.equal(contextWindowFor(null), 200_000);
  });
});

// ─────────────────────────────── launch validation ──────────────────────────────

describe('launch validation', () => {
  test('accepts valid combinations', () => {
    validateModelMode('claude-opus-5-5', 'plan', 'xhigh');
    validateModelMode(undefined, undefined, undefined);
  });
  test('rejects shell metacharacters and unknown enums', () => {
    assert.throws(() => validateModelMode('claude-opus-5 & calc'), /invalid model/);
    assert.throws(() => validateModelMode(undefined, 'yolo'), /invalid permissionMode/);
    assert.throws(() => validateModelMode(undefined, undefined, 'ultra'), /invalid effort/);
    assert.throws(() => validateModelMode(undefined, undefined, 'high; calc'), /invalid effort/);
  });
});

// ─────────────────────────────── transcript parser ──────────────────────────────

/** Build a fixture transcript + companion subagent files in a temp dir. */
function fixture(): { file: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-test-'));
  const id = '11111111-2222-3333-4444-555555555555';
  const file = path.join(dir, `${id}.jsonl`);
  const ts = (m: number) => new Date(Date.UTC(2026, 9, 17, 10, m)).toISOString();
  const usage1 = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000 };

  const lines = [
    // real human prompt
    { type: 'user', timestamp: ts(0), cwd: 'C:\\proj', version: '2.1.263', gitBranch: 'main',
      message: { role: 'user', content: 'do the thing' } },
    // ONE api message split over TWO jsonl lines (same message.id) — usage must count once
    { type: 'assistant', timestamp: ts(1), effort: 'high',
      message: { id: 'msg_1', model: 'claude-opus-5', usage: usage1,
        content: [{ type: 'text', text: 'starting' }] } },
    { type: 'assistant', timestamp: ts(1), effort: 'high',
      message: { id: 'msg_1', model: 'claude-opus-5', usage: usage1,
        content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent',
          input: { description: 'Review the branch', subagent_type: 'reviewer' } }] } },
    // async dispatch result (background agent)
    { type: 'user', timestamp: ts(2), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_bg',
        content: 'Async agent launched successfully. agentId: aaaa1111bbbb2222c' } ] } },
    // a foreground agent: dispatch + the finished report as its result
    { type: 'assistant', timestamp: ts(3),
      message: { id: 'msg_2', model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: 'tool_use', id: 'toolu_fg', name: 'Agent',
          input: { description: 'Quick check', subagent_type: 'reviewer', run_in_background: false } }] } },
    { type: 'user', timestamp: ts(4), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_fg', content: 'PASS — all good' } ] } },
    // harness notification: the background agent was killed with the process
    { type: 'user', timestamp: ts(5), isMeta: true, message: { role: 'user', content: [
      { type: 'text', text: '<task-notification>\n<task-id>aaaa1111bbbb2222c</task-id>\n<status>stopped</status>\n<summary>No completion record…</summary>\n</task-notification>' } ] } },
    // a synthetic API error line — must not become the model or pollute usage
    { type: 'assistant', timestamp: ts(6), isApiErrorMessage: true,
      message: { id: 'msg_err', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 },
        content: [{ type: 'text', text: 'API error: rate limited' }] } },
    // a sidechain (sub-agent) turn on another model — usage counts, identity does not
    { type: 'assistant', timestamp: ts(7), isSidechain: true, effort: 'low',
      message: { id: 'msg_side', model: 'claude-haiku-4-5', usage: { input_tokens: 7, output_tokens: 3 },
        content: [{ type: 'text', text: 'sidechain says hi' }] } },
    // the newest real turn decides the session's current model + effort
    { type: 'assistant', timestamp: ts(8), effort: 'max',
      message: { id: 'msg_3', model: 'claude-fable-5-1', usage: { input_tokens: 20, output_tokens: 10 },
        content: [{ type: 'text', text: 'done' }] } },
    { type: 'ai-title', aiTitle: 'Fixture session' },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { file, dir };
}

describe('transcript parser', () => {
  const { file } = fixture();
  const s = parseSession(file);

  test('bills one API message once, no matter how many jsonl lines it spans', () => {
    // msg_1 (100/50) + msg_2 (10/5) + sidechain msg_side (7/3) + msg_3 (20/10)
    assert.equal(s.usage.inputTokens, 100 + 10 + 7 + 20);
    assert.equal(s.usage.outputTokens, 50 + 5 + 3 + 10);
  });

  test('model and effort come from the newest REAL turn (no sidechain, no synthetic)', () => {
    assert.equal(s.model, 'claude-fable-5-1');
    assert.equal(s.effort, 'max');
  });

  test('synthetic error lines never enter byModel', () => {
    assert.ok(!('<synthetic>' in s.usage.byModel));
  });

  test('harness notifications are injected, not human prompts', () => {
    assert.equal(s.counts.prompts, 1); // only "do the thing"
    assert.equal(s.title, 'Fixture session');
  });

  test('background agent killed with the process is flagged orphaned; foreground completed', () => {
    assert.equal(s.agents.length, 2);
    const bg = s.agents.find((a) => a.background)!;
    const fg = s.agents.find((a) => !a.background)!;
    assert.equal(bg.status, 'stopped');
    assert.equal(bg.orphaned, true);
    assert.equal(bg.agentId, 'aaaa1111bbbb2222c');
    assert.equal(fg.status, 'completed');
    assert.equal(fg.orphaned, false);
  });
});

// ─────────────────────────────── subagent outcome ───────────────────────────────

describe('subagent outcome (orphan detection without a notification)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-sub-'));
  const sessionFile = path.join(dir, 'abcd1234-0000-0000-0000-000000000000.jsonl');
  fs.writeFileSync(sessionFile, '');
  const subDir = path.join(dir, 'abcd1234-0000-0000-0000-000000000000', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const write = (agentId: string, lines: unknown[], ageMin: number) => {
    const f = path.join(subDir, `agent-${agentId}.jsonl`);
    fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const t = new Date(Date.now() - ageMin * 60_000);
    fs.utimesSync(f, t, t); // backdate so the staleness check sees a quiet file
  };

  test('an agent that signed off with prose is completed', () => {
    write('done1', [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'FINAL REPORT: all good' }] } },
    ], 30);
    const o = agentOutcome(sessionFile, 'done1');
    assert.equal(o.outcome, 'completed');
    assert.equal(o.stale, false);
  });

  test('an agent whose file ends mid-loop and has been quiet is stale (killed)', () => {
    write('dead1', [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    ], 30);
    const o = agentOutcome(sessionFile, 'dead1');
    assert.equal(o.outcome, 'incomplete');
    assert.equal(o.stale, true);
  });

  test('a mid-loop agent with recent writes is NOT stale — it is still working', () => {
    write('live1', [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
    ], 0);
    const o = agentOutcome(sessionFile, 'live1');
    assert.equal(o.outcome, 'incomplete');
    assert.equal(o.stale, false);
  });

  test('a missing transcript claims nothing', () => {
    assert.equal(agentOutcome(sessionFile, 'nope').outcome, 'unknown');
  });
});

// ─────────────────────────────── follow-up queue ────────────────────────────────

describe('follow-up queue', () => {
  const id = 'q-test-session';
  test('one pending turn per session; clear removes it', () => {
    assert.equal(getQueued(id), null);
    setQueued(id, { prompt: 'first', cwd: 'C:\\proj' });
    setQueued(id, { prompt: 'second', cwd: 'C:\\proj' }); // replaces, not appends
    assert.equal(getQueued(id)!.prompt, 'second');
    assert.equal(queuedCount(id), 1);
    assert.equal(clearQueued(id), true);
    assert.equal(getQueued(id), null);
    assert.equal(queuedCount(id), 0);
  });
});

// ─────────────────────────────── incremental parsing ────────────────────────────

describe('incremental parsing', () => {
  test('chunked appends produce exactly the same session as a full parse', async () => {
    const { TranscriptParser, parseSession } = await import('../src/transcript.js');
    const { file } = fixture();
    const data = fs.readFileSync(file);
    const copy = file.replace('.jsonl', '-inc.jsonl');
    fs.writeFileSync(copy, '');
    const inc = new TranscriptParser(copy);
    // deliberately brutal chunking: 7-byte slices cut lines AND multi-byte chars
    for (let pos = 0; pos < data.length; pos += 7) {
      fs.appendFileSync(copy, data.subarray(pos, pos + 7));
      inc.parse();
    }
    assert.equal(JSON.stringify(inc.parse()), JSON.stringify(parseSession(copy)));
  });

  test('a truncated/replaced file resets to a clean full parse', async () => {
    const { TranscriptParser } = await import('../src/transcript.js');
    const { file } = fixture();
    const copy = file.replace('.jsonl', '-trunc.jsonl');
    fs.copyFileSync(file, copy);
    const p = new TranscriptParser(copy);
    const before = p.parse();
    fs.writeFileSync(copy, JSON.stringify({ type: 'user', timestamp: '2026-10-23T10:00:00Z', message: { role: 'user', content: 'fresh start' } }) + '\n');
    const after = p.parse();
    assert.ok(before.events.length > after.events.length);
    assert.equal(after.counts.prompts, 1);
    assert.equal(after.title, 'fresh start');
  });
});

// ─────────────────────────────── lastError (why a session stopped) ──────────────

describe('lastError', () => {
  test('a session whose last word is an API error reports why it stopped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-err-'));
    const file = path.join(dir, 'ee000000-0000-0000-0000-000000000000.jsonl');
    const lines = [
      { type: 'user', timestamp: '2026-10-23T08:00:00Z', message: { role: 'user', content: 'go' } },
      { type: 'assistant', timestamp: '2026-10-23T08:01:00Z', isApiErrorMessage: true,
        message: { id: 'e1', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your session limit · resets 2pm" }] } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const s = parseSession(file);
    assert.ok(s.lastError);
    assert.match(s.lastError!.text, /session limit/);
  });

  test('…but a later successful turn clears it', () => {
    // the main fixture ends with a real Fable turn after its synthetic error line
    const { file } = fixture();
    assert.equal(parseSession(file).lastError, null);
  });
});

// ─────────────────────────────── review notes ───────────────────────────────────

describe('review notes', () => {
  // Uses the real DATA_DIR (config is loaded before env could change), so the id is
  // clearly synthetic and the file is removed afterwards.
  const id = '00000000-0000-4000-8000-00000000test';

  test('set, merge, clear round-trip', async (t) => {
    const { getReview, setFileReview } = await import('../src/reviews.js');
    t.after(() => {
      try {
        fs.rmSync(path.join(os.homedir(), '.claude-session-viewer', 'reviews', `${id}.json`), { force: true });
      } catch {
        /* already gone */
      }
    });

    assert.deepEqual(getReview(id).files, {});
    let r = setFileReview(id, 'src/a.ts', 'needs-work', 'rename this');
    assert.equal(r.files['src/a.ts'].verdict, 'needs-work');
    r = setFileReview(id, 'src/a.ts', 'approved', 'rename this'); // verdict change keeps the note
    assert.equal(r.files['src/a.ts'].verdict, 'approved');
    assert.equal(r.files['src/a.ts'].note, 'rename this');
    r = setFileReview(id, 'src/a.ts', null, ''); // clear removes the entry entirely
    assert.ok(!('src/a.ts' in r.files));
    assert.equal(getReview(id).files['src/a.ts'], undefined);
  });

  test('invalid verdicts are rejected; notes are capped', async () => {
    const { setFileReview } = await import('../src/reviews.js');
    assert.throws(() => setFileReview(id, 'x', 'meh' as never, ''), /invalid verdict/);
    const r = setFileReview(id, 'x', 'question', 'y'.repeat(9000));
    assert.equal(r.files['x'].note.length, 4000);
    setFileReview(id, 'x', null, ''); // clean up the entry
  });
});

// ─────────────────────────────── fork & rewind ───────────────────────────────────

describe('fork & rewind', () => {
  // A 2-turn transcript with uuids, like the CLI writes. The cut point is prompt u3.
  function branchFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-branch-'));
    const id = 'bb000000-0000-4000-8000-0000000btest';
    const file = path.join(dir, `${id}.jsonl`);
    const lines = [
      { type: 'user', uuid: 'u1', sessionId: id, timestamp: '2026-10-30T08:00:00Z', cwd: 'C:/x', message: { role: 'user', content: 'first idea' } },
      { type: 'assistant', uuid: 'a1', sessionId: id, timestamp: '2026-10-30T08:01:00Z', message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'done first' }] } },
      { type: 'user', uuid: 'u3', sessionId: id, timestamp: '2026-10-30T08:02:00Z', message: { role: 'user', content: 'wrong turn — chase the bad idea' } },
      { type: 'assistant', uuid: 'a3', sessionId: id, timestamp: '2026-10-30T08:03:00Z', message: { id: 'm3', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'chased it' }] } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return { dir, id, file };
  }

  test('rewind truncates at the prompt and backs up the removed tail', async (t) => {
    const { trimSession } = await import('../src/branch.js');
    const { id, file } = branchFixture();
    const before = parseSession(file);
    assert.equal(before.counts.prompts, 2);

    const r = trimSession(file, id, 'u3');
    t.after(() => fs.rmSync(r.backup, { force: true }));

    const after = parseSession(file);
    assert.equal(after.counts.prompts, 1); // the bad turn is gone
    assert.equal(after.events.at(-1)?.text, 'done first');
    assert.match(r.promptExcerpt, /wrong turn/);
    // the backup holds exactly what was removed, so a wrong rewind is recoverable
    const backup = fs.readFileSync(r.backup, 'utf8');
    assert.match(backup, /chase the bad idea/);
    assert.match(backup, /chased it/);
    assert.equal(Buffer.byteLength(backup), r.removedBytes);
  });

  test('rewinding at the first prompt is refused (would empty the session)', async () => {
    const { trimSession } = await import('../src/branch.js');
    const { id, file } = branchFixture();
    assert.throws(() => trimSession(file, id, 'u1'), /first prompt/);
    assert.throws(() => trimSession(file, id, 'nope'), /not found/);
  });

  test('fork copies the prefix under a new id and records the lineage link', async (t) => {
    const { forkSession, lineageFor, removeForkLink } = await import('../src/branch.js');
    const { id, file } = branchFixture();
    const r = forkSession(file, id, 'u3');
    t.after(() => {
      removeForkLink(r.id);
      fs.rmSync(r.filePath, { force: true });
    });

    // original untouched
    assert.equal(parseSession(file).counts.prompts, 2);
    // fork = everything before the cut, rewritten to the new session id
    const forked = parseSession(r.filePath);
    assert.equal(forked.counts.prompts, 1);
    assert.equal(forked.events.at(-1)?.text, 'done first');
    for (const line of fs.readFileSync(r.filePath, 'utf8').trim().split('\n')) {
      assert.equal(JSON.parse(line).sessionId, r.id);
    }
    // lineage is recorded both ways
    assert.equal(lineageFor(r.id).forkedFrom?.id, id);
    assert.ok(lineageFor(id).forks.some((f) => f.id === r.id));
    assert.match(lineageFor(r.id).forkedFrom!.promptExcerpt, /wrong turn/);
    // and a deleted fork's link goes away
    assert.equal(removeForkLink(r.id), true);
    assert.equal(lineageFor(r.id).forkedFrom, null);
  });
});

// ─────────────────────────────── summary store ───────────────────────────────────

describe('summary store', () => {
  test('round-trips, is stat-keyed, and survives a new instance (persisted)', async () => {
    const { SummaryStore } = await import('../src/summaries.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-sum-'));
    const storePath = path.join(dir, 'summaries.json');
    const fake = { id: 'x', title: 'Test' } as never; // summaries are opaque to the store

    const a = new SummaryStore(storePath);
    const stat = { mtimeMs: 111, size: 222 };
    assert.equal(a.get('f.jsonl', stat), null);
    a.put('f.jsonl', stat, fake);
    assert.deepEqual(a.get('f.jsonl', stat), fake);
    // a changed file must MISS — stale summaries are worse than no summaries
    assert.equal(a.get('f.jsonl', { mtimeMs: 112, size: 222 }), null);
    assert.equal(a.get('f.jsonl', { mtimeMs: 111, size: 223 }), null);

    a.flush();
    const b = new SummaryStore(storePath); // fresh instance = server restart
    assert.deepEqual(b.get('f.jsonl', stat), fake);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a corrupt store file falls back to empty instead of throwing', async () => {
    const { SummaryStore } = await import('../src/summaries.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-sum2-'));
    const storePath = path.join(dir, 'summaries.json');
    fs.writeFileSync(storePath, '{ not json');
    const s = new SummaryStore(storePath);
    assert.equal(s.get('x', { mtimeMs: 1, size: 1 }), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ─────────────────────────────── server-side changeset ───────────────────────────

describe('session changeset (server port)', () => {
  const E = (e: Record<string, unknown>) =>
    ({ uuid: null, parentUuid: null, ts: null, isSidechain: false, ...e }) as never;

  test('cumulative write→edit diff, isNewFile, and the stated why', async () => {
    const { sessionChangeset } = await import('../src/changeset.js');
    const events = [
      E({ seq: 0, kind: 'user_prompt', text: 'bygg a' }),
      E({ seq: 1, kind: 'reasoning', text: 'skapar filen med två rader' }),
      E({ seq: 2, kind: 'tool_call', tool: 'Write', input: { file_path: 'a.ts', content: 'one\ntwo' } }),
      E({ seq: 3, kind: 'tool_call', tool: 'Edit', input: { file_path: 'a.ts', old_string: 'two', new_string: 'three' } }),
    ];
    const [entry] = sessionChangeset(events as never);
    assert.equal(entry.path, 'a.ts');
    assert.equal(entry.isNewFile, true);
    assert.equal(entry.fragmentsOnly, false);
    // cumulative: tom fil → one\nthree (edit applicerad på den skrivna texten)
    assert.deepEqual(
      entry.diff.map((d: { type: string; text: string }) => `${d.type}:${d.text}`),
      ['add:one', 'add:three'],
    );
    assert.equal(entry.ops.length, 2);
    assert.match(entry.ops[0].why?.text ?? '', /två rader/);
  });

  test('edit replacement containing $-patterns is spliced literally', async () => {
    const { sessionChangeset } = await import('../src/changeset.js');
    const events = [
      E({ seq: 0, kind: 'tool_call', tool: 'Write', input: { file_path: 'b.ts', content: 'const x = A;' } }),
      E({ seq: 1, kind: 'tool_call', tool: 'Edit', input: { file_path: 'b.ts', old_string: 'A', new_string: '"$&$$"' } }),
    ];
    const [entry] = sessionChangeset(events as never);
    const final = entry.diff.filter((d: { type: string }) => d.type !== 'del').map((d: { text: string }) => d.text).join('\n');
    assert.equal(final, 'const x = "$&$$";'); // String.replace hade korrumperat detta
  });

  test('edit-only files are fragmentsOnly, and why stops at the previous user prompt', async () => {
    const { sessionChangeset } = await import('../src/changeset.js');
    const events = [
      E({ seq: 0, kind: 'reasoning', text: 'detta hör till FÖRRA turnen' }),
      E({ seq: 1, kind: 'user_prompt', text: 'ny turn' }),
      E({ seq: 2, kind: 'tool_call', tool: 'Edit', input: { file_path: 'c.ts', old_string: 'x', new_string: 'y' } }),
    ];
    const [entry] = sessionChangeset(events as never);
    assert.equal(entry.fragmentsOnly, true);
    assert.deepEqual(entry.diff, []);
    assert.equal(entry.ops[0].before, 'x');
    assert.equal(entry.ops[0].after, 'y');
    assert.equal(entry.ops[0].why, undefined); // reasoning på andra sidan prompten räknas inte
  });
});

// ─────────────────────────────── archive ─────────────────────────────────────────

describe('archive', () => {
  test('moves the transcript and its companion dir into archive/', async () => {
    const { archiveFile } = await import('../src/index-store.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-arch-'));
    const id = 'aa000000-0000-4000-8000-00000000arch';
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, '{"type":"user"}\n');
    fs.mkdirSync(path.join(dir, id));
    fs.writeFileSync(path.join(dir, id, 'note.txt'), 'companion');

    const r = archiveFile(file, id);

    assert.equal(fs.existsSync(file), false); // borta från skannad plats
    assert.equal(fs.existsSync(r.archived), true);
    assert.equal(path.basename(path.dirname(r.archived)), 'archive');
    assert.equal(fs.readFileSync(path.join(dir, 'archive', id, 'note.txt'), 'utf8'), 'companion');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ─────────────────────────────── pricing: sonnet 5.5 cache ───────────────────────

describe('sonnet 5.5 cache read', () => {
  test('reads at the standard 10% — $0.20 on $2 input', async () => {
    const { cacheReadMultFor } = await import('../src/pricing.js');
    assert.equal(cacheReadMultFor('claude-sonnet-5-5'), 0.1);
  });
});

// ─────────────────────────────── providers ───────────────────────────────────────

describe('providers', () => {
  test('model-name validation allows vendor shapes, rejects shell metacharacters', async () => {
    const { isValidProviderModel } = await import('../src/providers.js');
    assert.equal(isValidProviderModel('llama3.3:70b'), true);     // ollama tag
    assert.equal(isValidProviderModel('qwen3-coder:30b'), true);
    assert.equal(isValidProviderModel('moonshotai/kimi-k2'), true); // router-style
    assert.equal(isValidProviderModel('claude-opus-5-5'), true);
    assert.equal(isValidProviderModel('bad model'), false);        // mellanslag
    assert.equal(isValidProviderModel('x;rm -rf'), false);         // shell
    assert.equal(isValidProviderModel('a"b'), false);
    assert.equal(isValidProviderModel(''), false);
  });

  test('validateModelMode: claude-only for Anthropic, vendor names with a provider', async () => {
    const { validateModelMode } = await import('../src/launch.js');
    assert.doesNotThrow(() => validateModelMode('claude-opus-5-5', 'plan', 'high'));
    assert.throws(() => validateModelMode('llama3.3:70b', 'plan', 'high'), /invalid model/);
    assert.doesNotThrow(() => validateModelMode('llama3.3:70b', 'plan', 'high', true));
    assert.throws(() => validateModelMode('x;rm', 'plan', 'high', true), /invalid model/);
  });

  test('discovery parsers read Ollama tags and Anthropic-style model lists', async () => {
    const { parseOllamaTags, parseModelsList } = await import('../src/providers.js');
    assert.deepEqual(
      parseOllamaTags({ models: [{ name: 'qwen3-coder:30b' }, { name: 'gpt-oss:20b' }, { name: '' }] }),
      ['qwen3-coder:30b', 'gpt-oss:20b'],
    );
    assert.deepEqual(parseOllamaTags({}), []);
    assert.deepEqual(parseModelsList({ data: [{ id: 'kimi-k2-turbo' }, { id: 'kimi-latest' }] }), [
      'kimi-k2-turbo',
      'kimi-latest',
    ]);
    assert.deepEqual(parseModelsList({ data: 'nope' }), []);
  });

  test('store round-trip: add, mask token, update keeps token, session binding, remove', async (t) => {
    const { addProvider, listProviders, updateProvider, removeProvider, providerAuth,
            setSessionProvider, getSessionProvider } = await import('../src/providers.js');
    t.after(() => {
      // städa bort testposterna ur den riktiga DATA_DIR-filen
      for (const p of listProviders()) if (p.name.startsWith('__test_')) removeProvider(p.id);
      setSessionProvider('00000000-0000-4000-8000-0000000ptest', null);
    });

    const created = addProvider({
      name: '__test_ollama',
      baseUrl: 'http://127.0.0.1:11434/',
      kind: 'ollama',
      models: ['qwen3-coder:30b'],
    });
    assert.equal(created.baseUrl, 'http://127.0.0.1:11434'); // trailing slash strippad
    assert.equal(created.hasToken, false);

    const withKey = updateProvider(created.id, { token: 'sk-test-abcd1234' });
    assert.equal(withKey.hasToken, true);
    assert.equal(withKey.tokenHint, '…1234'); // aldrig hela nyckeln
    assert.ok(!JSON.stringify(listProviders()).includes('sk-test-abcd1234'));

    // uppdatering UTAN token-fält behåller nyckeln
    const renamed = updateProvider(created.id, { name: '__test_ollama2' });
    assert.equal(renamed.hasToken, true);
    assert.equal(providerAuth(created.id)?.token, 'sk-test-abcd1234'); // internt: hela

    setSessionProvider('00000000-0000-4000-8000-0000000ptest', created.id);
    assert.equal(getSessionProvider('00000000-0000-4000-8000-0000000ptest'), created.id);

    assert.equal(removeProvider(created.id), true);
    // bindningen städas när providern tas bort
    assert.equal(getSessionProvider('00000000-0000-4000-8000-0000000ptest'), null);
    assert.equal(providerAuth(created.id), null);
  });

  test('bad inputs are rejected', async () => {
    const { addProvider } = await import('../src/providers.js');
    assert.throws(() => addProvider({ name: 'x', baseUrl: 'ftp://nej', kind: 'ollama' }), /http/);
    assert.throws(() => addProvider({ name: '', baseUrl: 'http://x', kind: 'ollama' }), /name/);
    assert.throws(() => addProvider({ name: 'x', baseUrl: 'http://x', kind: 'wat' }), /kind/);
    assert.throws(
      () => addProvider({ name: 'x', baseUrl: 'http://x', kind: 'ollama', models: ['ok', 'in valid'] }),
      /invalid model/,
    );
  });
});

// ─────────────────────────── bare mode + instructions file ───────────────────────

describe('provider bare mode and instructions file', () => {
  test('spawn command carries --bare and --append-system-prompt-file', async (t) => {
    const { addProvider, removeProvider } = await import('../src/providers.js');
    const { launchSession } = await import('../src/launch.js');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-instr-'));
    const instr = path.join(dir, 'small.md');
    fs.writeFileSync(instr, '# rules\n');
    const p = addProvider({
      name: '__test_bare',
      baseUrl: 'http://127.0.0.1:1',
      kind: 'ollama',
      bare: true,
      instructionsFile: instr,
    });
    t.after(() => {
      removeProvider(p.id);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    assert.equal(p.bare, true);
    assert.equal(p.instructionsFile, instr);

    const res = launchSession({
      prompt: 'hej',
      cwd: os.tmpdir(),
      provider: p.id,
      model: 'qwen3.5:9b',
      dryRun: true,
    });
    assert.match(res.command, / --bare /);
    assert.ok(res.command.includes('--append-system-prompt-file'));
    assert.ok(res.command.includes('small.md'));
    assert.equal(res.providerBaseUrl, 'http://127.0.0.1:1');
  });

  test('a nonexistent instructions file is rejected', async () => {
    const { addProvider } = await import('../src/providers.js');
    assert.throws(
      () =>
        addProvider({
          name: '__test_bad',
          baseUrl: 'http://127.0.0.1:1',
          kind: 'ollama',
          instructionsFile: 'C:/finns/inte/alls.md',
        }),
      /not found/,
    );
  });
});

describe('provider turns require an explicit model', () => {
  test('launch and resume without model throw a clear error', async (t) => {
    const { addProvider, removeProvider } = await import('../src/providers.js');
    const { launchSession, resumeSession } = await import('../src/launch.js');
    const p = addProvider({ name: '__test_nomodel', baseUrl: 'http://127.0.0.1:1', kind: 'ollama' });
    t.after(() => removeProvider(p.id));

    assert.throws(
      () => launchSession({ prompt: 'x', cwd: os.tmpdir(), provider: p.id, dryRun: true }),
      /model is required/,
    );
    assert.throws(
      () => resumeSession('00000000-0000-4000-8000-0000000mtest', {
        prompt: 'x', cwd: os.tmpdir(), provider: p.id, dryRun: true,
      }),
      /model is required/,
    );
  });
});
