import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { FullSession, SessionReview, Verdict } from '../types';
import { sessionChangeset, lineDiff, type ChangesetEntry } from '../diff';
import { fileName, clock } from '../util';

const LINE_CAP = 600;

/**
 * The session's work as ONE reviewable changeset — the "pull request view" of what
 * Claude did. Per changed file: a cumulative diff (first known content → final),
 * the stated rationale next to each change, your verdict + note (stored on the
 * server, so a review follows you across devices), a jump into the decision map at
 * the exact moment of each change, and an "explain" button that drafts a teaching
 * prompt into the composer so the session walks you through its own trade-offs.
 */
export function Changeset({
  session,
  onJump,
  onInject,
}: {
  session: FullSession;
  onJump: (seq: number) => void;
  onInject: (text: string) => void;
}) {
  // Live snapshots carry only the event TAIL for huge sessions; a changeset needs
  // every Write/Edit since the beginning, so fetch the full session once if capped.
  const capped = session.eventsTotal != null && session.eventsTotal > session.events.length;
  const [full, setFull] = useState<FullSession | null>(null);
  useEffect(() => {
    setFull(null);
    if (!capped) return;
    let gone = false;
    api.session(session.id).then((s) => {
      if (!gone) setFull(s);
    }).catch(() => {});
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id, capped]);
  const src = full ?? session;

  // Recompute only when events actually land, not on every live snapshot object.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const changes = useMemo(() => sessionChangeset(src.events), [src.events.length, src.id]);

  const [review, setReview] = useState<SessionReview>({ files: {}, updatedAt: null });
  useEffect(() => {
    api.reviewNotes(session.id).then(setReview).catch(() => {});
  }, [session.id]);

  const save = useCallback(
    (path: string, verdict: Verdict | null, note: string) => {
      api.setReviewNote(session.id, { path, verdict, note }).then(setReview).catch(() => {});
    },
    [session.id],
  );

  const verdictOf = (p: string) => review.files[p]?.verdict ?? null;
  const counts = useMemo(() => {
    const c = { approved: 0, 'needs-work': 0, question: 0 };
    for (const e of changes) {
      const v = verdictOf(e.path);
      if (v) c[v]++;
    }
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes, review]);

  // Open findings → the next follow-up prompt: the review goes back into the session.
  const sendFindings = () => {
    const open = changes.filter((e) => {
      const v = verdictOf(e.path);
      return v === 'needs-work' || v === 'question';
    });
    if (!open.length) return;
    const parts = open.map((e) => {
      const r = review.files[e.path];
      const tag = r.verdict === 'needs-work' ? 'NEEDS WORK' : 'QUESTION';
      return `## ${e.path}  [${tag}]\n${r.note || '(no note — see the file)'}`;
    });
    onInject(
      `I reviewed this session's changes. Address these findings file by file — fix the NEEDS WORK items and answer the QUESTIONs. Leave approved files alone beyond what the findings require.\n\n${parts.join('\n\n')}`,
    );
  };

  if (!changes.length) {
    return <div className="muted pad">No Write/Edit changes in this session — nothing to review.</div>;
  }

  return (
    <div className="changeset">
      <div className="cs-toolbar">
        <span className="cs-summary">
          {changes.length} file{changes.length === 1 ? '' : 's'} changed
          {capped && !full && <span className="muted"> · loading full history…</span>}
        </span>
        <span className="cs-counts">
          <b className="v-ok">{counts.approved} ✓</b> <b className="v-bad">{counts['needs-work']} ✗</b>{' '}
          <b className="v-q">{counts.question} ?</b> of {changes.length} reviewed
        </span>
        {(counts['needs-work'] > 0 || counts.question > 0) && (
          <button className="btn tiny" title="Draft the open findings as the next follow-up prompt" onClick={sendFindings}>
            ↩ send findings to composer
          </button>
        )}
      </div>

      {changes.map((e) => (
        <FileCard
          key={e.path}
          entry={e}
          review={review.files[e.path]}
          onVerdict={(v) => save(e.path, v, review.files[e.path]?.note ?? '')}
          onNote={(note) => save(e.path, verdictOf(e.path), note)}
          onJump={onJump}
          onExplain={() =>
            onInject(
              `Teach me about one change you made in this session, as if walking a reviewer through it.\nFile: ${e.path}\n\nExplain: (1) what problem the change solves and how; (2) the key decision in it and the alternatives you considered or could have chosen, with their trade-offs; (3) what I should double-check when reviewing it; (4) one thing from it worth learning and reusing elsewhere. Be concrete and quote the actual code where it helps.`,
            )
          }
        />
      ))}
    </div>
  );
}

function FileCard({
  entry,
  review,
  onVerdict,
  onNote,
  onJump,
  onExplain,
}: {
  entry: ChangesetEntry;
  review?: { verdict: Verdict | null; note: string };
  onVerdict: (v: Verdict | null) => void;
  onNote: (note: string) => void;
  onJump: (seq: number) => void;
  onExplain: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(review?.note ?? '');
  useEffect(() => setNote(review?.note ?? ''), [review?.note]);
  const v = review?.verdict ?? null;
  const adds = entry.diff.filter((l) => l.type === 'add').length;
  const dels = entry.diff.filter((l) => l.type === 'del').length;
  const lastWhy = [...entry.ops].reverse().find((o) => o.why)?.why;

  const vbtn = (val: Verdict, label: string, cls: string, title: string) => (
    <button
      className={`chip ${v === val ? `on ${cls}` : ''}`}
      title={title}
      onClick={() => onVerdict(v === val ? null : val)}
    >
      {label}
    </button>
  );

  return (
    <div className={`cs-file ${v ? `cs-${v}` : ''}`}>
      <div className="cs-file-head">
        <button className="cs-file-name" onClick={() => setOpen((o) => !o)} title={entry.path}>
          <span className="cs-caret">{open ? '▾' : '▸'}</span>
          <b>{fileName(entry.path)}</b>
          <span className="mono cs-path">{entry.path}</span>
        </button>
        <span className="change-stat">
          {entry.isNewFile && <span className="op op-write">new</span>}
          {entry.fragmentsOnly ? (
            <span className="muted" title="Only edits were recorded — the full file content never appears in the transcript, so the diffs below are the exact edited fragments.">
              {entry.ops.length} edit{entry.ops.length === 1 ? '' : 's'}
            </span>
          ) : (
            <>
              <span className="add">+{adds}</span> <span className="del">−{dels}</span>
            </>
          )}
        </span>
        <span className="cs-actions">
          {vbtn('approved', '✓', 'v-ok', 'Looks good')}
          {vbtn('needs-work', '✗', 'v-bad', 'Needs work — add a note')}
          {vbtn('question', '?', 'v-q', 'Question for the session — add a note')}
          <button className="chip" title="Draft a teaching prompt about this change into the composer" onClick={onExplain}>
            explain
          </button>
        </span>
      </div>

      {lastWhy && (
        <div className="cs-why" title="Nearest stated rationale before the change (from the decision map)">
          <span className="cs-why-k">why</span> {lastWhy.text}{' '}
          <button className="linkbtn" onClick={() => onJump(lastWhy.seq)}>
            ↗ context
          </button>
        </div>
      )}

      {(v === 'needs-work' || v === 'question' || (review?.note ?? '') !== '') && (
        <textarea
          className="cs-note"
          placeholder={v === 'question' ? 'Your question about this file…' : 'What needs to change…'}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => note !== (review?.note ?? '') && onNote(note)}
        />
      )}

      {open && <FileDiff entry={entry} onJump={onJump} />}
    </div>
  );
}

function FileDiff({ entry, onJump }: { entry: ChangesetEntry; onJump: (seq: number) => void }) {
  const [showAll, setShowAll] = useState(false);
  return (
    <div className="cs-diff">
      <div className="cs-ops">
        {entry.ops.map((o, i) => (
          <button key={o.seq} className="linkbtn" title={o.why?.text} onClick={() => onJump(o.seq)}>
            #{i + 1} {o.kind} {clock(o.ts)} ↗
          </button>
        ))}
      </div>
      {entry.fragmentsOnly ? (
        <FragmentDiffs entry={entry} />
      ) : (
        <>
          <div className="diff-lines">
            {(showAll ? entry.diff : entry.diff.slice(0, LINE_CAP)).map((l, i) => (
              <div key={i} className={`dl dl-${l.type}`}>
                <span className="gutter-sign">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>
                <span className="dl-text">{l.text || ' '}</span>
              </div>
            ))}
          </div>
          {entry.diff.length > LINE_CAP && !showAll && (
            <button className="more" onClick={() => setShowAll(true)}>
              ▼ show all {entry.diff.length.toLocaleString()} lines
            </button>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Edit-only files: the whole file never appears in the transcript, so the honest
 * cumulative view is each edited fragment, old → new, in order.
 */
function FragmentDiffs({ entry }: { entry: ChangesetEntry }) {
  return (
    <>
      <div className="muted cs-frag-note">
        Edits only — the transcript never carries this file's full content, so these are the exact fragments changed:
      </div>
      {entry.ops
        .filter((o) => o.kind === 'edit')
        .map((o, i) => (
          <div key={o.seq} className="diff-lines cs-frag">
            <div className="cs-frag-head mono">edit #{i + 1}</div>
            {lineDiff(o.before ?? '', o.after ?? '').map((l, j) => (
              <div key={j} className={`dl dl-${l.type}`}>
                <span className="gutter-sign">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>
                <span className="dl-text">{l.text || ' '}</span>
              </div>
            ))}
          </div>
        ))}
    </>
  );
}
