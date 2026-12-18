import { useState } from 'react';
import { api } from '../api';
import type { ProviderInfo } from '../types';

/**
 * Manage model providers beyond Anthropic: subscription vendors with an
 * Anthropic-compatible endpoint (Kimi/Moonshot, Z.ai/GLM, DeepSeek, …) and local
 * runtimes (Ollama, LM Studio, llama.cpp). A provider is a name + base URL + your
 * subscription key; its model list can be fetched from the endpoint or typed in.
 * Keys are stored server-side only — this dialog never gets them back.
 */
export function ProvidersDialog({
  providers,
  onChanged,
  onClose,
}: {
  providers: ProviderInfo[];
  onChanged: () => void; // re-fetch the provider list after any mutation
  onClose: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null); // provider id or '' for new
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [kind, setKind] = useState('anthropic-compat');
  const [token, setToken] = useState('');
  const [modelsText, setModelsText] = useState('');
  const [bare, setBare] = useState(true);
  const [instructionsFile, setInstructionsFile] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const startNew = () => {
    setEditing('');
    setName('');
    setBaseUrl('');
    setKind('anthropic-compat');
    setToken('');
    setModelsText('');
    setBare(true); // right default for small models
    setInstructionsFile('');
    setNote('');
  };

  const startEdit = (p: ProviderInfo) => {
    setEditing(p.id);
    setName(p.name);
    setBaseUrl(p.baseUrl);
    setKind(p.kind);
    setToken(''); // write-only: blank = keep the stored key
    setModelsText(p.models.join('\n'));
    setBare(p.bare);
    setInstructionsFile(p.instructionsFile ?? '');
    setNote('');
  };

  const save = async () => {
    setBusy(true);
    setNote('');
    const models = modelsText
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      if (editing === '') {
        await api.addProvider({ name, baseUrl, kind, token: token || undefined, models, bare, instructionsFile });
      } else if (editing) {
        await api.updateProvider(editing, {
          name,
          baseUrl,
          kind,
          // undefined = keep the stored key; a typed value replaces it
          ...(token ? { token } : {}),
          models,
          bare,
          instructionsFile, // '' clears
        });
      }
      setEditing(null);
      onChanged();
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const discover = async (id: string) => {
    setBusy(true);
    setNote('');
    try {
      const r = await api.discoverModels(id);
      setNote(`Found ${r.models.length} model${r.models.length === 1 ? '' : 's'}.`);
      onChanged();
      if (editing === id) setModelsText(r.models.join('\n'));
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      await api.deleteProvider(id);
      if (editing === id) setEditing(null);
      onChanged();
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Model providers</h2>
        <p className="muted">
          Run turns against another model: a subscription vendor with an Anthropic-compatible endpoint,
          or a local runtime (Ollama ≥ 0.14, LM Studio, llama.cpp). The session, its context and all
          tools stay the same — only the model answering changes. <b>The chosen endpoint receives the
          full conversation</b>, so add providers you trust with your code.
        </p>

        {providers.map((p) => (
          <div key={p.id} className="prov-row">
            <div className="prov-main">
              <b>{p.name}</b> <span className="muted">({p.kind === 'ollama' ? 'local / Ollama' : 'Anthropic-compatible'})</span>
              <div className="mono muted prov-url">{p.baseUrl}</div>
              <div className="muted">
                {p.models.length} model{p.models.length === 1 ? '' : 's'}
                {p.hasToken ? ` · key ${p.tokenHint}` : ' · no key'}
              </div>
            </div>
            <div className="prov-actions">
              <button className="btn tiny" disabled={busy} onClick={() => discover(p.id)} title="Ask the endpoint which models it serves">
                ⟳ fetch models
              </button>
              <button className="btn tiny" disabled={busy} onClick={() => startEdit(p)}>
                edit
              </button>
              <button className="btn tiny" disabled={busy} onClick={() => remove(p.id)} title="Remove this provider (sessions bound to it fall back to Anthropic)">
                ✕
              </button>
            </div>
          </div>
        ))}
        {!providers.length && editing === null && (
          <div className="muted pad">
            No providers yet. Examples: Ollama at <code>http://127.0.0.1:11434</code> (kind: local),
            Moonshot/Kimi at <code>https://api.moonshot.ai/anthropic</code>, Z.ai/GLM at{' '}
            <code>https://api.z.ai/api/anthropic</code> (kind: Anthropic-compatible, with your
            subscription key).
          </div>
        )}

        {editing === null ? (
          <div className="modal-actions">
            <button className="btn" onClick={onClose}>
              Close
            </button>
            <button className="btn primary" onClick={startNew}>
              + Add provider
            </button>
          </div>
        ) : (
          <div className="prov-form">
            <label>Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Ollama / Kimi / GLM" />
            <label>Base URL</label>
            <input
              className="mono"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="http://127.0.0.1:11434 or https://api.moonshot.ai/anthropic"
            />
            <label>Kind</label>
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="anthropic-compat">Anthropic-compatible (subscription vendor)</option>
              <option value="ollama">Local / Ollama (models via /api/tags)</option>
            </select>
            <label>Subscription key {editing ? <span className="muted">(leave blank to keep the stored one)</span> : <span className="muted">(local runtimes need none)</span>}</label>
            <input
              className="mono"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="sk-…"
              autoComplete="off"
            />
            <label className="checkline">
              <input type="checkbox" checked={bare} onChange={(e) => setBare(e.target.checked)} />
              Bare mode — skip CLAUDE.md, hooks and auto-memory (recommended for small models: the
              Claude-sized instructions drown them and eat the context window)
            </label>
            <label>
              Instructions file <span className="muted">(server path; short rules written for this model — passed as --append-system-prompt-file)</span>
            </label>
            <input
              className="mono"
              value={instructionsFile}
              onChange={(e) => setInstructionsFile(e.target.value)}
              placeholder="C:\Users\simon\Desktop\Simon\agent-instructions\small-models.md"
            />
            <label>Models (one per line — or use ⟳ fetch models after saving)</label>
            <textarea
              className="mono"
              rows={4}
              value={modelsText}
              onChange={(e) => setModelsText(e.target.value)}
              placeholder={'qwen3-coder:30b\nkimi-k2-turbo'}
            />
            {note && <div className="muted">{note}</div>}
            <div className="modal-actions">
              <button className="btn" disabled={busy} onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button className="btn primary" disabled={busy || !name.trim() || !baseUrl.trim()} onClick={save}>
                {busy ? 'Saving…' : 'Save provider'}
              </button>
            </div>
          </div>
        )}
        {editing === null && note && <div className="muted">{note}</div>}
      </div>
    </div>
  );
}
