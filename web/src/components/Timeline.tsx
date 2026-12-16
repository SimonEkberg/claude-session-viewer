import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { Focus, FullSession, NormEvent } from '../types';
import { clock, fileName, bytes, TOOL_ICON } from '../util';
import { DiffDialog } from './DiffDialog';

type Filters = {
  reasoning: boolean;
  tools: boolean;
  text: boolean;
  prompts: boolean;
  injected: boolean;
};

const DEFAULT_FILTERS: Filters = {
  reasoning: true,
  tools: true,
  text: true,
  prompts: true,
  injected: false,
};

export function Timeline({
  session,
  focus,
  onClearFocus,
  jumpTo,
  onBranch,
  onLoadEarlier,
}: {
  session: FullSession;
  focus: Focus | null;
  onClearFocus: () => void;
  /** Scroll to this event (from the Changeset's ↗ links); n distinguishes repeats. */
  jumpTo?: { seq: number; n: number } | null;
  /** Fork a linked session at this prompt, or rewind (delete from it onward). */
  onBranch?: (action: 'fork' | 'trim', uuid: string) => void;
  /** Fetch the next page of events older than what's loaded (server-capped tail). */
  onLoadEarlier?: () => Promise<void> | void;
}) {
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [diffPath, setDiffPath] = useState<string | null>(null); // Write/Edit preview
  // Big sessions (5000+ events) made the whole app feel slow: every snapshot
  // re-rendered thousands of DOM rows. Render only the newest rows by default;
  // "show earlier" opts into the full list per session.
  const [showAll, setShowAll] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  useEffect(() => setShowAll(false), [session.id]);

  // Jump from the Changeset to the exact event. The target may sit above the render
  // cap, so un-cap first, then scroll once the row exists; flash it so the eye lands.
  useEffect(() => {
    if (!jumpTo) return;
    setShowAll(true);
    stick.current = false; // don't let auto-scroll yank us back to the bottom
    const t = setTimeout(() => {
      const el = document.querySelector(`[data-seq="${jumpTo.seq}"]`);
      if (el) {
        el.scrollIntoView({ block: 'center' });
        el.classList.add('row-flash');
        setTimeout(() => el.classList.remove('row-flash'), 2200);
      }
    }, 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTo?.n]);

  // Pair each tool_result to its originating tool_call so we render action→result as one unit.
  const resultFor = useMemo(() => {
    const m = new Map<string, NormEvent>();
    for (const e of session.events)
      if (e.kind === 'tool_result' && e.forToolUseId) m.set(e.forToolUseId, e);
    return m;
  }, [session]);

  // tool_result events are always folded into their tool_call and never shown on
  // their own, so exclude them from the "N / M events" denominator — otherwise the
  // count implies filters are hiding rows that were never displayable.
  const shownable = useMemo(
    () => session.events.filter((e) => e.kind !== 'tool_result').length,
    [session],
  );

  const matchesFocus = (e: NormEvent): boolean => {
    if (!focus) return true;
    switch (focus.type) {
      case 'prompts':
        return e.kind === 'user_prompt' && !e.injected;
      case 'kind':
        return e.kind === focus.kind;
      case 'errors':
        return e.kind === 'tool_call' && !!e.toolUseId && resultFor.get(e.toolUseId)?.ok === false;
      case 'tool':
        return e.kind === 'tool_call' && e.tool === focus.tool;
    }
  };

  // Memoized so state flips that don't change the data (scroll position, diff
  // dialog) never re-filter thousands of events.
  const { rendered, hiddenRows, visibleCount } = useMemo(() => {
    const visible = session.events.filter((e) => {
      if (e.kind === 'tool_result') return false; // folded into its tool_call
      if (focus) return matchesFocus(e); // focus overrides the chip filters
      if (e.kind === 'reasoning') return filters.reasoning;
      if (e.kind === 'tool_call') return filters.tools;
      if (e.kind === 'assistant_text') return filters.text;
      if (e.kind === 'user_prompt') return e.injected ? filters.injected : filters.prompts;
      return true;
    });
    // DOM row cap (independent of the server-side live-snapshot cap).
    const RENDER_CAP = 1200;
    const r = showAll || visible.length <= RENDER_CAP ? visible : visible.slice(-RENDER_CAP);
    return { rendered: r, hiddenRows: visible.length - r.length, visibleCount: visible.length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, focus, filters, showAll]);
  const tailOnly = session.eventsTotal != null && session.eventsTotal > session.events.length;

  // --- Land on the latest row automatically ---------------------------------
  const endRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // whether new content should keep us pinned to the bottom
  const prevTotal = useRef(session.events.length);
  const [atBottom, setAtBottom] = useState(true);

  const scrollToEnd = (behavior: ScrollBehavior = 'auto') =>
    requestAnimationFrame(() => endRef.current?.scrollIntoView({ block: 'end', behavior }));

  // On session change (and initial mount / tab return, which remounts): jump to latest.
  useEffect(() => {
    stick.current = true;
    setAtBottom(true);
    scrollToEnd('auto');
    prevTotal.current = session.events.length;
  }, [session.id]);

  // Live growth: only auto-follow if the user is pinned to the bottom. Filtering
  // (which also changes `visible`) does NOT move the viewport — we key off the raw
  // event count so a filter change never yanks the scroll position.
  useEffect(() => {
    if (session.events.length > prevTotal.current && stick.current) scrollToEnd('smooth');
    prevTotal.current = session.events.length;
  }, [session.events.length]);

  // Track scroll position to toggle the follow behaviour + the jump button.
  useEffect(() => {
    const el = endRef.current?.closest('.content-area') as HTMLElement | null;
    if (!el) return;
    const onScroll = () => {
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      const near = dist < 140;
      stick.current = near;
      setAtBottom(near);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => el.removeEventListener('scroll', onScroll);
  }, [session.id]);

  return (
    <div className="timeline">
      {focus && (
        <div className="focus-banner">
          <span>
            Inspecting <b>{focus.label}</b> — {visibleCount} {visibleCount === 1 ? 'event' : 'events'}
          </span>
          <button className="chip on" onClick={onClearFocus}>
            ✕ clear
          </button>
        </div>
      )}
      <div className={`filters ${focus ? 'dimmed' : ''}`}>
        {(
          [
            ['prompts', 'Prompts'],
            ['reasoning', 'Reasoning'],
            ['tools', 'Tools'],
            ['text', 'Says'],
            ['injected', 'System'],
          ] as [keyof Filters, string][]
        ).map(([k, label]) => (
          <button
            key={k}
            className={`chip ${!focus && filters[k] ? 'on' : ''}`}
            onClick={() => {
              onClearFocus();
              setFilters((f) => ({ ...f, [k]: !f[k] }));
            }}
          >
            {label}
          </button>
        ))}
        <span className="filters-count">
          {visibleCount} / {shownable} events
        </span>
      </div>

      <div className="rail">
        {(hiddenRows > 0 || tailOnly) && (
          <div className="rail-trim">
            {tailOnly && (
              <span>
                Loaded the latest {session.events.length.toLocaleString()} of{' '}
                {session.eventsTotal!.toLocaleString()} events.{' '}
                {onLoadEarlier && (
                  <button
                    className="chip"
                    disabled={loadingEarlier}
                    onClick={async () => {
                      setLoadingEarlier(true);
                      try {
                        await onLoadEarlier();
                      } finally {
                        setLoadingEarlier(false);
                      }
                    }}
                  >
                    {loadingEarlier ? 'loading…' : '⇡ load earlier events'}
                  </button>
                )}{' '}
              </span>
            )}
            {hiddenRows > 0 && (
              <>
                <span>
                  Showing the newest {rendered.length.toLocaleString()} rows, {hiddenRows.toLocaleString()} earlier
                  hidden for speed.
                </span>
                <button className="chip" onClick={() => setShowAll(true)}>
                  show earlier rows
                </button>
              </>
            )}
          </div>
        )}
        {rendered.map((e) => (
          <div key={e.seq} data-seq={e.seq} className="row-anchor">
            <MemoRow
              e={e}
              result={e.toolUseId ? resultFor.get(e.toolUseId) : undefined}
              onPreview={setDiffPath}
              onBranch={onBranch}
            />
          </div>
        ))}
        <div ref={endRef} className="rail-end" />
      </div>

      {!atBottom && (
        <button
          className="jump-latest"
          onClick={() => {
            stick.current = true;
            setAtBottom(true);
            scrollToEnd('smooth');
          }}
        >
          ↓ latest
        </button>
      )}

      {diffPath && <DiffDialog session={session} path={diffPath} onClose={() => setDiffPath(null)} />}
    </div>
  );
}

/**
 * A transcript event is immutable once written (the file is append-only), so a row
 * identified by its seq only ever changes when its tool_result lands. Comparing by
 * seq instead of object identity lets every unchanged row skip re-rendering — each
 * live snapshot is a fresh parse with all-new object identities, so without this,
 * every tick re-rendered every visible row, enough main-thread work to make typing
 * in the composer lag behind the keyboard.
 */
const MemoRow = memo(
  Row,
  (a, b) =>
    a.e.seq === b.e.seq &&
    (a.result?.seq ?? -1) === (b.result?.seq ?? -1) &&
    a.onPreview === b.onPreview &&
    a.onBranch === b.onBranch,
);

function Row({
  e,
  result,
  onPreview,
  onBranch,
}: {
  e: NormEvent;
  result?: NormEvent;
  onPreview?: (path: string) => void;
  onBranch?: (action: 'fork' | 'trim', uuid: string) => void;
}) {
  // Rewind is destructive (the tail is backed up, but the session loses it), so it
  // takes an inline confirm — same pattern as deleting a session in the sidebar.
  const [confirmTrim, setConfirmTrim] = useState(false);
  if (e.kind === 'user_prompt') {
    const branchable = !e.injected && !e.isSidechain && !!e.uuid && !!onBranch;
    return (
      <Node dotClass={e.injected ? 'dot-system' : 'dot-prompt'} sidechain={e.isSidechain} ts={e.ts}>
        <div className={`card ${e.injected ? 'card-system' : 'card-prompt'}`}>
          <div className="card-head">
            <span className="glyph">{e.injected ? '⚙' : '👤'}</span>
            <span className="card-title">{e.injected ? 'System / injected' : 'User prompt'}</span>
            {branchable && !confirmTrim && (
              <span className="prompt-actions">
                <button
                  className="btn tiny"
                  title="Fork: start a new linked session with the context up to (not including) this prompt — the original stays untouched"
                  onClick={() => onBranch!('fork', e.uuid!)}
                >
                  ⑂ fork
                </button>
                <button
                  className="btn tiny trim-btn"
                  title="Rewind: delete this prompt and everything after it from the session (the removed part is backed up)"
                  onClick={() => setConfirmTrim(true)}
                >
                  ✂ rewind
                </button>
              </span>
            )}
          </div>
          {confirmTrim && (
            <div className="trim-confirm">
              <span>
                Delete this prompt and <b>everything after it</b> from the session? The removed part is backed up
                server-side.
              </span>
              <button
                className="si-del-yes"
                onClick={() => {
                  setConfirmTrim(false);
                  onBranch!('trim', e.uuid!);
                }}
              >
                Rewind to here
              </button>
              <button className="si-del-no" onClick={() => setConfirmTrim(false)}>
                Cancel
              </button>
            </div>
          )}
          <Collapsible text={e.text || ''} lines={e.injected ? 2 : 8} />
        </div>
      </Node>
    );
  }

  if (e.kind === 'reasoning') {
    return (
      <Node dotClass="dot-reason" sidechain={e.isSidechain} ts={e.ts}>
        <div className="card card-reason">
          <div className="card-head">
            <span className="glyph">💭</span>
            <span className="card-title">Reasoning — why</span>
          </div>
          <Collapsible text={e.text || ''} lines={4} />
        </div>
      </Node>
    );
  }

  if (e.kind === 'assistant_text') {
    return (
      <Node dotClass="dot-say" sidechain={e.isSidechain} ts={e.ts}>
        <div className="card card-say">
          <div className="card-head">
            <span className="glyph">💬</span>
            <span className="card-title">Claude says</span>
          </div>
          <Collapsible text={e.text || ''} lines={8} />
        </div>
      </Node>
    );
  }

  // tool_call (+ folded result)
  const ok = result?.ok;
  const status = ok === undefined ? 'pending' : ok ? 'ok' : 'error';
  // Write/Edit inputs carry the content, so we can reconstruct + preview the file
  // (same diff view the Files tab uses) straight from the decision map.
  const canPreview = (e.tool === 'Write' || e.tool === 'Edit') && e.targetKind === 'file' && !!e.target && !!onPreview;
  return (
    <Node dotClass={`dot-tool ${status}`} spinning={status === 'pending'} sidechain={e.isSidechain} ts={e.ts}>
      <div className={`card card-tool ${status}`}>
        <div className="card-head">
          <span className="glyph">{TOOL_ICON[e.targetKind || 'other'] || '🔧'}</span>
          <span className="tool-name">{e.tool}</span>
          {e.targetKind === 'file' ? (
            <span
              className={`target ${canPreview ? 'clickable' : ''}`}
              title={canPreview ? `Preview ${e.target}` : e.target}
              onClick={canPreview ? () => onPreview!(e.target!) : undefined}
            >
              {fileName(e.target)}
            </span>
          ) : (
            <span className="target mono" title={e.target}>
              {e.target}
            </span>
          )}
          <span className={`status-pill ${status}`}>
            {status === 'pending' ? (
              <>
                <span className="spinner" /> running…
              </>
            ) : status === 'ok' ? (
              '✓'
            ) : (
              '✗ error'
            )}
            {result?.bytes ? ` ${bytes(result.bytes)}` : ''}
          </span>
          {canPreview && (
            <button className="btn tiny preview-btn" title="Preview file changes" onClick={() => onPreview!(e.target!)}>
              ⇄ preview
            </button>
          )}
        </div>
        {result?.preview ? <Collapsible text={result.preview} lines={3} mono /> : null}
      </div>
    </Node>
  );
}

function Node({
  children,
  dotClass,
  spinning,
  sidechain,
  ts,
}: {
  children: React.ReactNode;
  dotClass: string;
  spinning?: boolean;
  sidechain: boolean;
  ts: string | null;
}) {
  return (
    <div className={`node ${sidechain ? 'sidechain' : ''}`}>
      <div className="gutter">
        {spinning ? <span className="spinner gutter-spinner" /> : <span className={`dot ${dotClass}`} />}
        <span className="ts">{clock(ts)}</span>
      </div>
      <div className="body">
        {sidechain && <span className="sub-badge">sub-agent</span>}
        {children}
      </div>
    </div>
  );
}

function Collapsible({
  text,
  lines,
  mono,
}: {
  text: string;
  lines: number;
  mono?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const isLong = text.split('\n').length > lines || text.length > lines * 90;
  return (
    <div className={`content ${mono ? 'mono' : ''} ${open || !isLong ? 'open' : 'clamped'}`}
         style={!open && isLong ? ({ ['--lines' as any]: lines }) : undefined}>
      <pre>{text}</pre>
      {isLong && (
        <button className="more" onClick={() => setOpen((o) => !o)}>
          {open ? '▲ less' : '▼ more'}
        </button>
      )}
    </div>
  );
}
