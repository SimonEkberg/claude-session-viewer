import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

/**
 * Model providers beyond Anthropic.
 *
 * Claude Code reads ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN at startup, and a
 * growing set of services speak the Anthropic Messages protocol: subscription
 * vendors (Moonshot/Kimi, Z.ai/GLM, DeepSeek, …) and LOCAL runtimes (Ollama ≥0.14,
 * LM Studio, llama.cpp's server). Each viewer turn is its own spawned process, so
 * the provider is a per-turn choice: point the env somewhere else and the same
 * harness — tools, transcript, session — runs against another model. The context
 * follows automatically, because --resume rebuilds it from the local transcript.
 *
 * Deliberately NOT here: Anthropic pay-per-token (ANTHROPIC_API_KEY). The owner
 * wants subscriptions and local models only; Anthropic access stays on the CLI's
 * own subscription auth.
 *
 * Tokens live in DATA_DIR/providers.json on the single-user machine and are never
 * sent to the browser — the API returns hasToken + a hint (last 4 chars) only.
 */

export type ProviderKind = 'anthropic-compat' | 'ollama';

export interface Provider {
  id: string;
  name: string;
  baseUrl: string;
  kind: ProviderKind;
  token?: string;
  models: string[];
  /** Spawn with --bare: skip CLAUDE.md auto-discovery, hooks, auto-memory etc. —
   *  the big instruction set drowns a small model (and eats its 32K window). */
  bare?: boolean;
  /** Passed as --append-system-prompt-file: short instructions written FOR a
   *  small model, instead of the repo's Claude-sized CLAUDE.md. */
  instructionsFile?: string;
}

/** What the browser is allowed to see — never the token itself. */
export interface PublicProvider {
  id: string;
  name: string;
  baseUrl: string;
  kind: ProviderKind;
  models: string[];
  hasToken: boolean;
  tokenHint: string | null;
  bare: boolean;
  instructionsFile: string | null;
}

/** What a spawn needs. */
export interface ProviderAuth {
  id: string;
  baseUrl: string;
  token: string;
  bare: boolean;
  instructionsFile: string | null;
}

interface StoreShape {
  v: 1;
  providers: Provider[];
  /** sessionId -> providerId: which provider a session last ran on (resume default). */
  sessions: Record<string, string>;
}

const STORE_PATH = path.join(DATA_DIR, 'providers.json');
let store: StoreShape | null = null;

function load(): StoreShape {
  if (store) return store;
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    if (raw?.v === 1 && Array.isArray(raw.providers)) {
      store = { v: 1, providers: raw.providers, sessions: raw.sessions ?? {} };
      return store;
    }
  } catch {
    /* missing/corrupt — start empty */
  }
  store = { v: 1, providers: [], sessions: {} };
  return store;
}

function save(): void {
  const s = load();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STORE_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STORE_PATH);
}

// Model names across vendors: ollama tags carry ':' (llama3.3:70b), router-style
// ids carry '/' (org/model). The charset is also the SHELL-safety boundary — the
// model goes on the spawned command line, so nothing outside this set may pass.
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,99}$/;

export function isValidProviderModel(model: string): boolean {
  return MODEL_NAME_RE.test(model);
}

const KINDS = new Set<ProviderKind>(['anthropic-compat', 'ollama']);

function validateBaseUrl(u: string): string {
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    throw Object.assign(new Error(`invalid baseUrl: ${u}`), { code: 400 });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('baseUrl must be http(s)'), { code: 400 });
  }
  return u.replace(/\/+$/, ''); // the CLI appends /v1/messages itself
}

function validateModels(models: unknown): string[] {
  if (models == null) return [];
  if (!Array.isArray(models)) throw Object.assign(new Error('models must be an array'), { code: 400 });
  const out: string[] = [];
  for (const m of models.slice(0, 100)) {
    const name = String(m).trim();
    if (!name) continue;
    if (!isValidProviderModel(name)) throw Object.assign(new Error(`invalid model name: ${name}`), { code: 400 });
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function toPublic(p: Provider): PublicProvider {
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    kind: p.kind,
    models: p.models,
    hasToken: !!p.token,
    tokenHint: p.token ? `…${p.token.slice(-4)}` : null,
    bare: !!p.bare,
    instructionsFile: p.instructionsFile ?? null,
  };
}

/** A real, readable file on this machine — the flag is useless otherwise. */
function validateInstructionsFile(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  const p = String(input).trim();
  if (!p) return undefined; // '' clears the field
  if (p.length > 500 || /[\r\n]/.test(p)) throw Object.assign(new Error('invalid instructions file path'), { code: 400 });
  try {
    if (!fs.statSync(p).isFile()) throw new Error('not a file');
  } catch {
    throw Object.assign(new Error(`instructions file not found: ${p}`), { code: 400 });
  }
  return p;
}

export function listProviders(): PublicProvider[] {
  return load().providers.map(toPublic);
}

/** Full credentials for a spawn — internal use only, never serialized to a client. */
export function providerAuth(id: string): ProviderAuth | null {
  const p = load().providers.find((x) => x.id === id);
  if (!p) return null;
  // Local runtimes ignore the token but the CLI requires one to be set.
  return {
    id: p.id,
    baseUrl: p.baseUrl,
    token: p.token || 'local',
    bare: !!p.bare,
    instructionsFile: p.instructionsFile ?? null,
  };
}

export function addProvider(input: {
  name?: unknown;
  baseUrl?: unknown;
  kind?: unknown;
  token?: unknown;
  models?: unknown;
  bare?: unknown;
  instructionsFile?: unknown;
}): PublicProvider {
  const s = load();
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 40) throw Object.assign(new Error('name is required (max 40 chars)'), { code: 400 });
  const kind = String(input.kind ?? 'anthropic-compat') as ProviderKind;
  if (!KINDS.has(kind)) throw Object.assign(new Error(`invalid kind: ${kind}`), { code: 400 });

  let id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'provider';
  while (s.providers.some((p) => p.id === id)) id += '2';

  const provider: Provider = {
    id,
    name,
    baseUrl: validateBaseUrl(String(input.baseUrl ?? '')),
    kind,
    token: sanitizeToken(input.token),
    models: validateModels(input.models),
    bare: input.bare === true || input.bare === 'true',
    instructionsFile: validateInstructionsFile(input.instructionsFile),
  };
  s.providers.push(provider);
  save();
  return toPublic(provider);
}

export function updateProvider(
  id: string,
  input: {
    name?: unknown;
    baseUrl?: unknown;
    kind?: unknown;
    token?: unknown;
    models?: unknown;
    bare?: unknown;
    instructionsFile?: unknown;
  },
): PublicProvider {
  const s = load();
  const p = s.providers.find((x) => x.id === id);
  if (!p) throw Object.assign(new Error('provider not found'), { code: 404 });
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (!name || name.length > 40) throw Object.assign(new Error('name is required (max 40 chars)'), { code: 400 });
    p.name = name;
  }
  if (input.baseUrl !== undefined) p.baseUrl = validateBaseUrl(String(input.baseUrl));
  if (input.kind !== undefined) {
    const kind = String(input.kind) as ProviderKind;
    if (!KINDS.has(kind)) throw Object.assign(new Error(`invalid kind: ${kind}`), { code: 400 });
    p.kind = kind;
  }
  // token: undefined = unchanged; empty string = clear; value = replace.
  if (input.token !== undefined) p.token = sanitizeToken(input.token);
  if (input.models !== undefined) p.models = validateModels(input.models);
  if (input.bare !== undefined) p.bare = input.bare === true || input.bare === 'true';
  if (input.instructionsFile !== undefined) p.instructionsFile = validateInstructionsFile(input.instructionsFile);
  save();
  return toPublic(p);
}

function sanitizeToken(token: unknown): string | undefined {
  if (token === undefined || token === null) return undefined;
  const t = String(token).trim();
  if (!t) return undefined;
  if (t.length > 500 || /[\r\n]/.test(t)) throw Object.assign(new Error('invalid token'), { code: 400 });
  return t;
}

export function removeProvider(id: string): boolean {
  const s = load();
  const before = s.providers.length;
  s.providers = s.providers.filter((p) => p.id !== id);
  for (const [sess, prov] of Object.entries(s.sessions)) if (prov === id) delete s.sessions[sess];
  if (s.providers.length === before) return false;
  save();
  return true;
}

// ── session → provider binding (so resumes stay on the model family you chose) ──

export function setSessionProvider(sessionId: string, providerId: string | null): void {
  const s = load();
  if (providerId) s.sessions[sessionId] = providerId;
  else delete s.sessions[sessionId];
  save();
}

export function getSessionProvider(sessionId: string): string | null {
  return load().sessions[sessionId] ?? null;
}

// ── model discovery ──────────────────────────────────────────────────────────────

/** Parse an Ollama /api/tags response into model names. Exported for tests. */
export function parseOllamaTags(body: unknown): string[] {
  const models = (body as { models?: { name?: unknown }[] })?.models;
  if (!Array.isArray(models)) return [];
  return models.map((m) => String(m?.name ?? '')).filter((n) => n && isValidProviderModel(n));
}

/** Parse an Anthropic-style /v1/models response into model ids. Exported for tests. */
export function parseModelsList(body: unknown): string[] {
  const data = (body as { data?: { id?: unknown }[] })?.data;
  if (!Array.isArray(data)) return [];
  return data.map((m) => String(m?.id ?? '')).filter((n) => n && isValidProviderModel(n));
}

/**
 * Ask the provider what models it has: Ollama lists its installed (downloaded)
 * models on /api/tags; Anthropic-compatible vendors often implement /v1/models.
 * Found models are merged into the stored list. Failure is survivable — the
 * models field can always be edited by hand.
 */
export async function discoverModels(id: string): Promise<string[]> {
  const s = load();
  const p = s.providers.find((x) => x.id === id);
  if (!p) throw Object.assign(new Error('provider not found'), { code: 404 });

  const url = p.kind === 'ollama' ? `${p.baseUrl}/api/tags` : `${p.baseUrl}/v1/models`;
  const headers: Record<string, string> = {};
  if (p.token) {
    headers['x-api-key'] = p.token;
    headers['authorization'] = `Bearer ${p.token}`;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  let body: unknown;
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    body = await res.json();
  } catch (err) {
    throw Object.assign(
      new Error(`could not list models from ${url}: ${err instanceof Error ? err.message : err}`),
      { code: 502 },
    );
  } finally {
    clearTimeout(timer);
  }

  const found = p.kind === 'ollama' ? parseOllamaTags(body) : parseModelsList(body);
  for (const m of found) if (!p.models.includes(m)) p.models.push(m);
  if (found.length) save();
  return p.models;
}
