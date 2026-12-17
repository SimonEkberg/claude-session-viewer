import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import type { Focus, FullSession, NormEvent, ProjectInfo, ProviderInfo, SessionSummary } from './types';
import { Sidebar } from './components/Sidebar';
import { MODELS, mergeModelOptions, type ModelChoice } from './constants';
import { SessionHeader, FilesPanel } from './components/SessionHeader';
import { Timeline } from './components/Timeline';
import { WorkingLocation } from './components/WorkingLocation';
import { Changeset } from './components/Changeset';
import { ReviewPanel } from './components/ReviewPanel';
import { NewSessionDialog } from './components/NewSessionDialog';
import { ProvidersDialog } from './components/ProvidersDialog';
import { FollowUpBar } from './components/FollowUpBar';

type Tab = 'timeline' | 'files' | 'changes' | 'review';

export function App() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [sessionsRoot, setSessionsRoot] = useState('');
  const [home, setHome] = useState('');
  const [canReveal, setCanReveal] = useState(false); // "reveal in file manager" available (loopback only)
  // Remember the last working directory a session was launched in, so the next New
  // Session defaults there instead of snapping back to home. This is the fix for
  // "new sessions keep originating in C:\Users\simon".
  const [lastCwd, setLastCwd] = useState(() => localStorage.getItem('csv.lastCwd') || '');
  const rememberCwd = useCallback((c: string) => {
    if (!c) return;
    localStorage.setItem('csv.lastCwd', c);
    setLastCwd(c);
  }, []);
  const [loading, setLoading] = useState(true);
  // Collapse the left session list (desktop) to give the conversation more width.
  // On mobile the master-detail layout already hides it, so this only affects desktop.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem('csv.sbCollapsed') === '1');
  const toggleSidebar = useCallback(
    () =>
      setSidebarCollapsed((v) => {
        localStorage.setItem('csv.sbCollapsed', v ? '0' : '1');
        return !v;
      }),
    [],
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  // On phones/tablets we show either the list or the detail, not both. Desktop
  // (>~820px) ignores this via CSS and shows both.
  const [mobilePane, setMobilePane] = useState<'list' | 'detail'>('list');
  const [session, setSession] = useState<FullSession | null>(null);
  const [tab, setTab] = useState<Tab>('timeline');
  const [live, setLive] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [pulse, setPulse] = useState(false); // brief "just got an update" flag
  const [serverActive, setServerActive] = useState(false); // a claude process is running for this session
  const [queuedCount, setQueuedCount] = useState(0); // follow-ups parked for this session
  // Live model list (curated lineup + models observed in local transcripts). Falls
  // back to the static MODELS constant inside mergeModelOptions when the call fails.
  const [modelChoices, setModelChoices] = useState<ModelChoice[]>(MODELS);
  useEffect(() => {
    api
      .models()
      .then((r) => setModelChoices(mergeModelOptions(r)))
      .catch(() => {
        /* static fallback already in place */
      });
  }, []);
  // Non-Anthropic providers (subscription vendors + local runtimes like Ollama).
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [showProviders, setShowProviders] = useState(false);
  const refreshProviders = useCallback(() => {
    api
      .providers()
      .then((r) => setProviders(r.providers))
      .catch(() => {
        /* provider-less UI still works */
      });
  }, []);
  useEffect(refreshProviders, [refreshProviders]);
  const [activeIds, setActiveIds] = useState<Set<string>>(new Set()); // all running sessions (machine-wide)
  // Sessions that went running → idle since you last looked at them: a "finished,
  // ready to continue" cue in the sidebar. Cleared when you open the session.
  const [idleReady, setIdleReady] = useState<Set<string>>(new Set());

  const unsubRef = useRef<(() => void) | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The id of the most recent openSession() request, so a slow response for a
  // previously-selected session can't overwrite the one the user just clicked.
  const openReqRef = useRef<string | null>(null);
  // Read inside the activity-stream callback without making the subscription
  // depend on (and tear down / re-open on) every selection or activity change.
  const prevActiveRef = useRef<Set<string>>(new Set());
  const selectedIdRef = useRef<string | null>(null);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  // Called on every live snapshot: refresh the session and flash "working" for a
  // few seconds. Combined with tailPending below, this reads as "actively working"
  // both while Claude streams text/thinking and while a tool is mid-execution.
  const onSessionUpdate = useCallback((s: FullSession) => {
    setSession(s);
    setPulse(true);
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    pulseTimer.current = setTimeout(() => setPulse(false), 6000);
  }, []);

  // True when the newest tool call has no result yet — Claude fired a tool and is
  // waiting on / running it (no transcript update arrives during that gap).
  const tailPending = useMemo(() => {
    if (!session) return false;
    let lastCall: (typeof session.events)[number] | undefined;
    const results = new Set<string>();
    for (const e of session.events) {
      if (e.kind === 'tool_result' && e.forToolUseId) results.add(e.forToolUseId);
      if (e.kind === 'tool_call') lastCall = e;
    }
    if (!lastCall?.toolUseId || results.has(lastCall.toolUseId)) return false;
    // Age-gate: a dangling tool_call from a session that died mid-tool (window
    // closed, crash — no result ever written) would otherwise spin "working…"
    // forever. Only treat it as in-flight if it's recent.
    const ts = lastCall.ts ? Date.parse(lastCall.ts) : NaN;
    if (!isNaN(ts) && Date.now() - ts > 5 * 60_000) return false;
    return true;
  }, [session]);

  // After an explicit Stop we KNOW nothing is running, but the transcript-based
  // fallbacks would keep the chip lit for minutes: a killed turn never writes its
  // missing tool_result (tailPending) and the kill itself triggers a snapshot
  // (pulse). Suppress both until a real process signal re-lights things.
  const [stopSuppress, setStopSuppress] = useState(false);
  // Events older than the server-capped tail, loaded on demand ("load earlier" /
  // jumps into old history). Kept separate from `session` because live snapshots
  // replace the whole session object each tick — merging happens in viewSession.
  const [older, setOlder] = useState<NormEvent[]>([]);
  const viewSession = useMemo(() => {
    if (!session || older.length === 0) return session;
    const firstSeq = session.events[0]?.seq ?? Number.POSITIVE_INFINITY;
    const prefix = older.filter((e) => e.seq < firstSeq);
    return prefix.length ? { ...session, events: [...prefix, ...session.events] } : session;
  }, [session, older]);
  const viewSessionRef = useRef<FullSession | null>(null);
  useEffect(() => {
    viewSessionRef.current = viewSession;
  }, [viewSession]);

  const mergeOlder = (existing: NormEvent[], incoming: NormEvent[]): NormEvent[] => {
    const known = new Set(existing.map((e) => e.seq));
    return [...existing, ...incoming.filter((e) => !known.has(e.seq))].sort((a, b) => a.seq - b.seq);
  };

  const onLoadEarlier = useCallback(async () => {
    const id = selectedIdRef.current;
    const first = viewSessionRef.current?.events[0]?.seq;
    if (!id || first == null || first === 0) return;
    const r = await api.olderEvents(id, first);
    if (r.events.length) setOlder((o) => mergeOlder(o, r.events));
  }, []);

  // Changeset → decision map navigation: jump to the event where a change happened.
  // The target may be older than what's loaded — page backwards until it is.
  const [jumpTo, setJumpTo] = useState<{ seq: number; n: number } | null>(null);
  const onJump = useCallback(async (seq: number) => {
    setTab('timeline');
    const id = selectedIdRef.current;
    let first = viewSessionRef.current?.events[0]?.seq;
    if (id && first != null && seq < first) {
      const collected: NormEvent[] = [];
      for (let guard = 0; first != null && seq < first && guard < 12; guard++) {
        try {
          const r = await api.olderEvents(id, first);
          if (!r.events.length) break;
          collected.unshift(...r.events);
          first = r.events[0]?.seq;
        } catch {
          break;
        }
      }
      if (collected.length) setOlder((o) => mergeOlder(o, collected));
    }
    setJumpTo((j) => ({ seq, n: (j?.n ?? 0) + 1 }));
  }, []);
  // Changeset → composer: review findings / teach-me prompts land as the next turn.
  const [inject, setInject] = useState<{ text: string; n: number } | null>(null);
  const onInject = useCallback((text: string) => {
    setInject((i) => ({ text, n: (i?.n ?? 0) + 1 }));
  }, []);
  // Rewind/fork from a prompt row in the decision map. Fork opens the new linked
  // session; rewind refetches the (now shorter) session when we're not live-tailing.
  const onBranch = useCallback(
    async (action: 'fork' | 'trim', uuid: string) => {
      if (!selectedId) return;
      try {
        if (action === 'fork') {
          const r = await api.fork(selectedId, uuid);
          await refreshList();
          await openSession(r.id);
        } else {
          await api.trim(selectedId, uuid);
          const s = await api.session(selectedId);
          if (selectedIdRef.current === selectedId) setSession(s);
          refreshList();
        }
      } catch (e) {
        alert(`Could not ${action === 'fork' ? 'fork' : 'rewind'} the session: ${e instanceof Error ? e.message : e}`);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedId],
  );

  const onStopTurn = useCallback(async () => {
    if (!selectedId) return;
    try {
      await api.stop(selectedId);
      setStopSuppress(true);
    } catch (e) {
      alert(`Could not stop the turn: ${e instanceof Error ? e.message : e}`);
    }
  }, [selectedId]);

  // `serverActive` is authoritative for turns launched/resumed through this tool
  // (the CLI process is alive the whole turn, including thinking). pulse/tailPending
  // are the transcript-based fallback for sessions driven elsewhere.
  const working = live && (serverActive || ((pulse || tailPending) && !stopSuppress));

  const refreshList = useCallback(async () => {
    const [{ sessions }, { projects, sessionsRoot, home, reveal }] = await Promise.all([api.sessions(), api.projects()]);
    setSessions(sessions);
    setProjects(projects);
    setSessionsRoot(sessionsRoot);
    setHome(home);
    setCanReveal(reveal);
    setLoading(false);
  }, []);

  useEffect(() => {
    refreshList();
  }, [refreshList]);

  // Machine-wide "which sessions are running" feed → sidebar indicators. Refresh the
  // list when the running set changes so counts/updated-times stay current for
  // sessions we're not actively viewing.
  useEffect(() => {
    return api.activityStream((ids) => {
      const next = new Set(ids);
      const prev = prevActiveRef.current;
      // A session that dropped out of the running set just finished a turn → flag
      // it "ready" (unless you're already watching it). Anything currently running
      // is by definition not idle, so clear any stale flag for it.
      setIdleReady((cur) => {
        const merged = new Set(cur);
        next.forEach((id) => merged.delete(id));
        prev.forEach((id) => {
          if (!next.has(id) && id !== selectedIdRef.current) merged.add(id);
        });
        return merged;
      });
      prevActiveRef.current = next;
      setActiveIds(next);
      refreshList();
    });
  }, [refreshList]);

  const stopLive = useCallback(() => {
    unsubRef.current?.();
    unsubRef.current = null;
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    setPulse(false);
    setServerActive(false);
  }, []);

  // Terminal stream conditions (deleted transcript, permanently closed connection):
  // leave live mode so the UI doesn't claim "Live" over stale data forever.
  const onStreamEnd = useCallback(
    (reason: string) => {
      stopLive();
      setLive(false);
      if (reason === 'deleted') {
        setSelectedId(null);
        setSession(null);
        setMobilePane('list');
        refreshList();
      }
    },
    [stopLive, refreshList],
  );

  const onActivity = useCallback((a: { active: boolean; queued: number }) => {
    setServerActive(a.active);
    setQueuedCount(a.queued);
    if (a.active) setStopSuppress(false); // a real turn started — stop suppressing
  }, []);

  const goLive = useCallback(
    (id: string) => {
      setLive(true);
      unsubRef.current = api.stream(id, onSessionUpdate, onActivity, onStreamEnd);
    },
    [onSessionUpdate, onActivity, onStreamEnd],
  );

  const openSession = useCallback(
    async (id: string) => {
      stopLive();
      setLive(false);
      setFocus(null);
      setTab('timeline');
      setSelectedId(id);
      selectedIdRef.current = id;
      setStopSuppress(false); // suppression is per open session
      // Opening a session acknowledges its "ready to continue" cue.
      setIdleReady((cur) => {
        if (!cur.has(id)) return cur;
        const n = new Set(cur);
        n.delete(id);
        return n;
      });
      setMobilePane('detail');
      setSession(null);
      setOlder([]); // loaded history is per session
      openReqRef.current = id;
      try {
        const s = await api.session(id);
        if (openReqRef.current === id) setSession(s); // ignore a stale, slower response
      } catch {
        if (openReqRef.current === id) setSession(null);
      }
    },
    [stopLive],
  );

  const toggleLive = useCallback(() => {
    if (!selectedId) return;
    if (live) {
      stopLive();
      setLive(false);
      return;
    }
    goLive(selectedId);
  }, [selectedId, live, stopLive, goLive]);

  useEffect(() => () => stopLive(), [stopLive]);

  const onLaunched = useCallback(
    async (id: string) => {
      setShowNew(false);
      await refreshList();
      await openSession(id);
      goLive(id);
    },
    [openSession, refreshList, goLive],
  );

  // After a follow-up turn is sent, make sure we're tailing so the continuation streams in.
  const onFollowUp = useCallback(() => {
    if (selectedId && !live) goLive(selectedId);
  }, [selectedId, live, goLive]);

  // Archive = move the transcript out of the scanned store (reversible by hand).
  const onArchive = useCallback(
    async (id: string) => {
      try {
        await api.archive(id);
      } catch (e) {
        alert(`Could not archive session: ${e instanceof Error ? e.message : e}`);
        return;
      }
      if (id === selectedId) {
        stopLive();
        setLive(false);
        setSelectedId(null);
        setSession(null);
        setMobilePane('list');
      }
      setIdleReady((cur) => {
        if (!cur.has(id)) return cur;
        const n = new Set(cur);
        n.delete(id);
        return n;
      });
      await refreshList();
    },
    [selectedId, stopLive, refreshList],
  );

  const onDelete = useCallback(
    async (id: string) => {
      try {
        await api.deleteSession(id);
      } catch (e) {
        alert(`Could not delete session: ${e instanceof Error ? e.message : e}`);
        return;
      }
      if (id === selectedId) {
        stopLive();
        setLive(false);
        setSelectedId(null);
        setSession(null);
        setMobilePane('list');
      }
      setIdleReady((cur) => {
        if (!cur.has(id)) return cur;
        const n = new Set(cur);
        n.delete(id);
        return n;
      });
      await refreshList();
    },
    [selectedId, stopLive, refreshList],
  );

  // Prefer where you last launched (a stable baseline), then the open session's dir,
  // then the busiest project. Keeps new sessions out of home unless you pick it.
  const defaultCwd = lastCwd || session?.cwd || projects[0]?.cwdGuess || '';

  // Titles for the lineage chips (⑂ forked from / forks), looked up from the list.
  const titleById = useMemo(() => new Map(sessions.map((s) => [s.id, s.title])), [sessions]);
  const titleFor = useCallback((id: string) => titleById.get(id) ?? `${id.slice(0, 8)}…`, [titleById]);

  return (
    <div className={`app mobile-${mobilePane} ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <Sidebar
        sessions={sessions}
        projects={projects}
        selectedId={selectedId}
        activeIds={activeIds}
        idleReady={idleReady}
        onSelect={openSession}
        onNew={() => setShowNew(true)}
        onDelete={onDelete}
        onArchive={onArchive}
        onProviders={() => setShowProviders(true)}
        onToggleCollapse={toggleSidebar}
        loading={loading}
      />
      {sidebarCollapsed && (
        <button className="sidebar-expand" onClick={toggleSidebar} title="Show sessions">
          ☰
        </button>
      )}

      <main className="main">
        {!session && (
          <div className="empty">
            <div className="empty-inner">
              <div className="empty-logo">◈</div>
              <h2>Claude Session Viewer</h2>
              <p>Pick a session on the left to see its decision map, or start a new one.</p>
              <p className="muted mono">watching: {sessionsRoot}</p>
            </div>
          </div>
        )}

        {session && (
          <>
            <SessionHeader
              session={session}
              live={live}
              working={working}
              onBack={() => setMobilePane('list')}
              onToggleLive={toggleLive}
              tab={tab}
              onTab={setTab}
              focus={focus}
              onInspect={setFocus}
              titleFor={titleFor}
              onOpen={openSession}
            />
            {tab === 'timeline' && working && (
              <WorkingLocation session={session} onStop={live && serverActive ? onStopTurn : undefined} />
            )}
            <div className="content-area">
              {tab === 'timeline' && (
                <Timeline
                  session={viewSession ?? session}
                  focus={focus}
                  onClearFocus={() => setFocus(null)}
                  jumpTo={jumpTo}
                  onBranch={onBranch}
                  onLoadEarlier={onLoadEarlier}
                />
              )}
              {tab === 'files' && <FilesPanel session={session} canReveal={canReveal} />}
              {tab === 'changes' && <Changeset session={session} onJump={onJump} onInject={onInject} />}
              {tab === 'review' && <ReviewPanel id={session.id} />}
            </div>
            <FollowUpBar
              key={session.id}
              session={session}
              onSent={onFollowUp}
              active={live && serverActive}
              queuedHint={queuedCount}
              models={modelChoices}
              providers={providers}
              inject={inject}
            />
          </>
        )}
      </main>

      {showNew && (
        <NewSessionDialog
          defaultCwd={defaultCwd}
          home={home}
          models={modelChoices}
          providers={providers}
          onCwdChosen={rememberCwd}
          onClose={() => setShowNew(false)}
          onLaunched={onLaunched}
        />
      )}
      {showProviders && (
        <ProvidersDialog providers={providers} onChanged={refreshProviders} onClose={() => setShowProviders(false)} />
      )}
    </div>
  );
}
