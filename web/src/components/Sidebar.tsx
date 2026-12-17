import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectInfo, SessionSummary } from '../types';
import { timeAgo } from '../util';
import { modelLabel } from '../constants';

export function Sidebar({
  sessions,
  projects,
  selectedId,
  activeIds,
  idleReady,
  onSelect,
  onNew,
  onDelete,
  onArchive,
  onProviders,
  onToggleCollapse,
  loading,
}: {
  sessions: SessionSummary[];
  projects: ProjectInfo[];
  selectedId: string | null;
  activeIds: Set<string>;
  idleReady: Set<string>;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onArchive?: (id: string) => void;
  onProviders?: () => void;
  onToggleCollapse?: () => void;
  loading: boolean;
}) {
  const [q, setQ] = useState('');
  const [project, setProject] = useState<string>('');
  const [confirm, setConfirm] = useState<{ id: string; kind: 'delete' | 'archive' } | null>(null);
  const [showRunning, setShowRunning] = useState(false);
  const runningRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const needle = q.toLowerCase();
    const list = sessions.filter(
      (s) =>
        (!project || s.projectDir === project) &&
        (!needle ||
          s.title.toLowerCase().includes(needle) ||
          s.id.includes(needle) ||
          (s.cwd || '').toLowerCase().includes(needle)),
    );
    // Running sessions float to the top so you can watch several at once; just-idle
    // "ready to continue" sessions sit right below them so you can see where to pick up.
    return [...list].sort((a, b) => {
      const ra = activeIds.has(a.id) ? 2 : idleReady.has(a.id) ? 1 : 0;
      const rb = activeIds.has(b.id) ? 2 : idleReady.has(b.id) ? 1 : 0;
      return ra !== rb ? rb - ra : b.mtimeMs - a.mtimeMs;
    });
  }, [sessions, q, project, activeIds, idleReady]);

  // All running sessions (ignores the search/project filter) for the dropdown below.
  const runningSessions = useMemo(
    () => sessions.filter((s) => activeIds.has(s.id)).sort((a, b) => b.mtimeMs - a.mtimeMs),
    [sessions, activeIds],
  );
  const runningCount = runningSessions.length;

  // Close the running dropdown on outside-click, and whenever nothing is running.
  useEffect(() => {
    if (runningCount === 0) setShowRunning(false);
  }, [runningCount]);
  useEffect(() => {
    if (!showRunning) return;
    const onDoc = (e: MouseEvent) => {
      if (runningRef.current && !runningRef.current.contains(e.target as Node)) setShowRunning(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [showRunning]);

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="brand-row">
          <div className="brand">
            <span className="logo">◈</span> Session Viewer
          </div>
          {onToggleCollapse && (
            <button className="sidebar-collapse-btn" onClick={onToggleCollapse} title="Collapse the sidebar">
              ◀
            </button>
          )}
        </div>
        <button className="btn primary" onClick={onNew}>
          + New session
        </button>
        {onProviders && (
          <button className="providers-btn" onClick={onProviders} title="Model providers: subscriptions and local models beyond Anthropic">
            ⚙ Model providers
          </button>
        )}
        {runningCount > 0 && (
          <div className="running-wrap" ref={runningRef}>
            <button
              className="running-count"
              onClick={() => setShowRunning((v) => !v)}
              title="Show running sessions"
            >
              <span className="spinner" /> {runningCount} running <span className="running-caret">▾</span>
            </button>
            {showRunning && (
              <div className="running-dropdown" role="menu">
                {runningSessions.map((s) => (
                  <button
                    key={s.id}
                    className="running-item"
                    role="menuitem"
                    onClick={() => {
                      setShowRunning(false);
                      onSelect(s.id);
                    }}
                  >
                    <span className="spinner si-spin" />
                    <span className="running-item-title">{s.title}</span>
                    <span className="running-item-meta">{timeAgo(s.updatedAt)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <input
        className="search"
        placeholder="Search title / id / path…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />

      <select className="project-select" value={project} onChange={(e) => setProject(e.target.value)}>
        <option value="">All projects ({sessions.length})</option>
        {projects.map((p) => (
          <option key={p.dir} value={p.dir}>
            {p.cwdGuess} ({p.sessionCount})
          </option>
        ))}
      </select>

      <div className="session-list">
        {loading && <div className="muted pad">Loading…</div>}
        {!loading && filtered.length === 0 && <div className="muted pad">No sessions.</div>}
        {filtered.map((s) => {
          const running = activeIds.has(s.id);
          const ready = !running && idleReady.has(s.id);
          const pending = confirm?.id === s.id ? confirm.kind : null;
          return (
            <div
              key={s.id}
              className={`session-item ${s.id === selectedId ? 'active' : ''} ${running ? 'running' : ''} ${
                ready ? 'ready' : ''
              }`}
            >
              <div className="si-main" role="button" tabIndex={0} onClick={() => onSelect(s.id)}>
                <div className="si-title">
                  {running && <span className="spinner si-spin" />}
                  {ready && <span className="ready-dot" title="Finished — ready to continue" />}
                  {s.title}
                </div>
                <div className="si-meta">
                  <span>{timeAgo(s.updatedAt)}</span>
                  <span className="dotsep">·</span>
                  <span>{s.counts.toolCalls} tools</span>
                  {s.counts.errors > 0 && <span className="err">· {s.counts.errors} err</span>}
                  {s.forkedFrom && (
                    <span
                      className="si-fork"
                      title={`Forked off another session before the prompt: "${s.forkedFrom.promptExcerpt}"`}
                    >
                      ⑂ fork
                    </span>
                  )}
                  {(s.forks?.length ?? 0) > 0 && (
                    <span className="si-fork" title={`${s.forks!.length} session(s) forked off this one`}>
                      ⑂ {s.forks!.length}
                    </span>
                  )}
                  {(s.agents || []).some((a) => a.orphaned) && (
                    <span
                      className="si-orphan"
                      title={`${(s.agents || []).filter((a) => a.orphaned).length} background agent(s) were killed before finishing`}
                    >
                      ⚠ agent
                    </span>
                  )}
                  {/* Same source as the detail card's pill (newest turn), so the list
                      and the open session always agree on the model. */}
                  {s.model && (
                    <span className="si-model" title={`${s.model}${s.effort ? ` · effort ${s.effort}` : ''}`}>
                      {modelLabel(s.model)}
                      {s.effort && <span className="si-effort">{s.effort}</span>}
                    </span>
                  )}
                </div>
                <div className="si-cwd" title={s.cwd || ''}>
                  {s.cwd || s.projectDir}
                </div>
              </div>

              {pending ? (
                <div className="si-confirm" onClick={(e) => e.stopPropagation()}>
                  <span>{pending === 'delete' ? 'Delete?' : 'Archive?'}</span>
                  <button
                    className="si-del-yes"
                    onClick={() => {
                      setConfirm(null);
                      if (pending === 'delete') onDelete(s.id);
                      else onArchive?.(s.id);
                    }}
                  >
                    {pending === 'delete' ? 'Delete' : 'Archive'}
                  </button>
                  <button className="si-del-no" onClick={() => setConfirm(null)}>
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="si-actions" onClick={(e) => e.stopPropagation()}>
                  {onArchive && (
                    <button
                      className="si-delete"
                      title={
                        running
                          ? 'Stop the running session before archiving'
                          : 'Archive: move the transcript to the project archive/ folder (reversible, nothing deleted)'
                      }
                      disabled={running}
                      onClick={() => setConfirm({ id: s.id, kind: 'archive' })}
                    >
                      🗄
                    </button>
                  )}
                  <button
                    className="si-delete"
                    title={running ? 'Stop the running session before deleting' : 'Delete session'}
                    disabled={running}
                    onClick={() => setConfirm({ id: s.id, kind: 'delete' })}
                  >
                    🗑
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
