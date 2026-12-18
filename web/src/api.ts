import type {
  ChangesetEntry,
  FsListing,
  ProviderInfo,
  FullSession,
  LaunchResult,
  NormEvent,
  PeersResponse,
  ProjectInfo,
  PromptImage,
  QueuedTurn,
  SessionReview,
  Verdict,
  ResumeResult,
  SessionSummary,
  UsageWindowsResponse,
} from './types';

async function j<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(await errText(r));
  return r.json() as Promise<T>;
}

/**
 * Extract a human error from a failed Response. Reads the body as text first so a
 * non-JSON error (a 413 "PayloadTooLargeError", a proxy's 502 HTML) doesn't turn
 * into a misleading "Unexpected token" JSON.parse error.
 */
async function errText(r: Response): Promise<string> {
  const t = await r.text().catch(() => '');
  try {
    return JSON.parse(t).error || t || r.statusText;
  } catch {
    return t || `${r.status} ${r.statusText}`;
  }
}

export const api = {
  projects: () =>
    j<{ sessionsRoot: string; home: string; projects: ProjectInfo[]; reveal: boolean }>('/api/projects'),
  /** Open a file in the OS file manager on the host (loopback-only; 403 otherwise). */
  reveal: async (path: string): Promise<void> => {
    const r = await fetch('/api/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    if (!r.ok) throw new Error(await errText(r));
  },
  sessions: (project?: string) =>
    j<{ sessions: SessionSummary[] }>(`/api/sessions${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  /** Newest events only (server caps the tail); eventsTotal says how many exist. */
  session: (id: string) => j<FullSession>(`/api/sessions/${id}`),
  /** The page of events just below `before` (for "load earlier"). */
  olderEvents: async (id: string, before: number): Promise<{ events: NormEvent[]; eventsTotal: number }> => {
    const s = await j<FullSession>(`/api/sessions/${id}?before=${before}`);
    return { events: s.events, eventsTotal: s.eventsTotal ?? s.events.length };
  },
  /** Per-file cumulative diffs + rationale, computed server-side. */
  changeset: (id: string) => j<{ entries: ChangesetEntry[]; eventsTotal: number }>(`/api/sessions/${id}/changeset`),
  /** Move the transcript to <project>/archive/ (reversible by hand; scanner skips it). */
  archive: async (id: string): Promise<{ ok: true; archived: string }> => {
    const r = await fetch(`/api/sessions/${id}/archive`, { method: 'POST' });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  reviewUrl: (id: string) => `/api/sessions/${id}/review.md`,
  reviewMarkdown: async (id: string) => {
    const r = await fetch(`/api/sessions/${id}/review.md`);
    if (!r.ok) throw new Error(`${r.status}`);
    return r.text();
  },
  /** Session collaboration allowlist: current peers + candidate sessions to pick from. */
  peers: (id: string) => j<PeersResponse>(`/api/sessions/${id}/peers`),
  setPeers: async (id: string, peers: string[]): Promise<{ peers: string[] }> => {
    const r = await fetch(`/api/sessions/${id}/peers`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ peers }),
    });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  launch: async (body: {
    prompt: string;
    cwd?: string;
    model?: string;
    effort?: string;
    permissionMode?: string;
    peers?: string[];
    images?: PromptImage[];
    provider?: string;
    dryRun?: boolean;
  }): Promise<LaunchResult> => {
    const r = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(await errText(r));
    return (await r.json()) as LaunchResult;
  },
  deleteSession: async (id: string): Promise<{ ok: true; deleted: string[] }> => {
    const r = await fetch(`/api/sessions/${id}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  fs: (path?: string) => j<FsListing>(`/api/fs${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  usageWindows: () => j<UsageWindowsResponse>('/api/usage/windows'),
  /** Live feed of which sessions have a running claude process. Returns unsubscribe. */
  activityStream(onActive: (ids: string[]) => void): () => void {
    const es = new EventSource('/api/activity/stream');
    es.addEventListener('activity', (ev) => {
      try {
        onActive(JSON.parse((ev as MessageEvent).data).active);
      } catch {
        /* ignore */
      }
    });
    return () => es.close();
  },
  resume: async (
    id: string,
    body: {
      prompt: string;
      cwd?: string;
      model?: string;
      effort?: string;
      permissionMode?: string;
      images?: PromptImage[];
      /** Provider id; '' = explicitly Anthropic; omitted = session's current. */
      provider?: string;
      dryRun?: boolean;
      /** Park the prompt instead of 409ing when a turn is already running. */
      queueIfBusy?: boolean;
    },
  ): Promise<ResumeResult & { queued?: boolean; queuedAt?: string }> => {
    const r = await fetch(`/api/sessions/${id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(await errText(r));
    return (await r.json()) as ResumeResult & { queued?: boolean; queuedAt?: string };
  },
  /** Model providers beyond Anthropic (tokens are write-only; never returned). */
  providers: () => j<{ providers: ProviderInfo[] }>('/api/providers'),
  addProvider: async (body: {
    name: string;
    baseUrl: string;
    kind: string;
    token?: string;
    models?: string[];
    bare?: boolean;
    instructionsFile?: string;
  }): Promise<ProviderInfo> => {
    const r = await fetch('/api/providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  updateProvider: async (
    id: string,
    body: {
      name?: string;
      baseUrl?: string;
      kind?: string;
      token?: string;
      models?: string[];
      bare?: boolean;
      instructionsFile?: string;
    },
  ): Promise<ProviderInfo> => {
    const r = await fetch(`/api/providers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  deleteProvider: async (id: string): Promise<{ removed: boolean }> => {
    const r = await fetch(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  /** Ask the provider which models it serves (Ollama tags / compat v1-models). */
  discoverModels: async (id: string): Promise<{ models: string[] }> => {
    const r = await fetch(`/api/providers/${encodeURIComponent(id)}/discover`, { method: 'POST' });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  /** Models the composer can offer: curated current lineup + locally observed. */
  models: () =>
    j<{
      curated: { id: string; label: string; note?: string }[];
      observed: { id: string; label: string }[];
    }>('/api/models'),
  /** Kill the in-flight turn (the claude process the viewer spawned). */
  stop: async (id: string): Promise<{ stopped: boolean }> => {
    const r = await fetch(`/api/sessions/${id}/stop`, { method: 'POST' });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  /** Your code-review verdicts + notes for a session (server-side, follows devices). */
  reviewNotes: (id: string) => j<SessionReview>(`/api/sessions/${id}/review-notes`),
  setReviewNote: async (
    id: string,
    body: { path: string; verdict: Verdict | null; note: string },
  ): Promise<SessionReview> => {
    const r = await fetch(`/api/sessions/${id}/review-notes/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  /** Rewind: delete a prompt + everything after it (server backs the tail up first). */
  trim: async (id: string, uuid: string): Promise<{ ok: true; removedBytes: number; backup: string }> => {
    const r = await fetch(`/api/sessions/${id}/trim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid }),
    });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  /** Fork: a new linked session seeded with the context up to (not incl.) the prompt. */
  fork: async (id: string, uuid: string): Promise<{ id: string; filePath: string }> => {
    const r = await fetch(`/api/sessions/${id}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid }),
    });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  /** The follow-up parked for this session, if any. */
  queue: (id: string) => j<{ queued: QueuedTurn | null }>(`/api/sessions/${id}/queue`),
  clearQueue: async (id: string): Promise<{ cleared: boolean }> => {
    const r = await fetch(`/api/sessions/${id}/queue`, { method: 'DELETE' });
    if (!r.ok) throw new Error(await errText(r));
    return r.json();
  },
  /** Subscribe to live session updates via SSE. Returns an unsubscribe fn. */
  stream(
    id: string,
    onSession: (s: FullSession) => void,
    onActivity?: (a: { active: boolean; queued: number }) => void,
    onError?: (e: string) => void,
  ): () => void {
    const es = new EventSource(`/api/sessions/${id}/stream`);
    es.addEventListener('session', (ev) => {
      try {
        onSession(JSON.parse((ev as MessageEvent).data));
      } catch (e) {
        onError?.(String(e));
      }
    });
    es.addEventListener('activity', (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data);
        onActivity?.({ active: !!d.active, queued: d.queued || 0 });
      } catch {
        /* ignore */
      }
    });
    // Server-side data error (named to avoid colliding with the built-in 'error').
    es.addEventListener('srv-error', (ev) => {
      try {
        onError?.(JSON.parse((ev as MessageEvent).data).message || 'server error');
      } catch {
        onError?.('server error');
      }
    });
    // The session's transcript was deleted out from under this stream.
    es.addEventListener('deleted', () => onError?.('deleted'));
    // Built-in connection error: transient blips auto-reconnect (readyState
    // CONNECTING); only a permanent CLOSED (e.g. the endpoint now 404s) is terminal.
    es.addEventListener('error', () => {
      if (es.readyState === EventSource.CLOSED) onError?.('closed');
    });
    return () => es.close();
  },
};
