/**
 * Token pricing, USD per million tokens. Base input/output rates; cache rates are
 * derived (Anthropic standard multipliers): 5-minute cache write = 1.25× input,
 * 1-hour cache write = 2× input, cache read = 0.1× input.
 *
 * Snapshot as of 2026-08-10. Sonnet 5 is on introductory pricing ($2/$10) through
 * 2026-08-31; standard is $3/$15. Override any of these via PRICING_OVERRIDES env
 * (JSON) if rates change so you don't have to touch code.
 */
export interface ModelRate {
  input: number;
  output: number;
}

// Snapshot refreshed 2026-10-17 from platform.claude.com/docs/en/about-claude/models/overview.
const BASE: Record<string, ModelRate> = {
  'claude-fable-5-1': { input: 10, output: 50 },
  'claude-mythos-5-1': { input: 10, output: 50 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 }, // "from" price — tiers may exceed this
  'claude-fable-5': { input: 10, output: 50 },
  'claude-mythos-5': { input: 10, output: 50 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-opus-4-5': { input: 5, output: 25 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

/**
 * Cache-read cost is no longer one flat 10% of input everywhere: Fable/Mythos 5.1
 * read at 2.5% ($0.25 on $10 input) and Opus 5.5 at 5% ($0.20 on $4). Sonnet 5.5
 * reads at $0.20 on $2 input = the standard 10%, so it takes no override here.
 * Unknown models keep the standard 10%.
 */
const CACHE_READ_BY_MODEL: Record<string, number> = {
  'claude-fable-5-1': 0.025,
  'claude-mythos-5-1': 0.025,
  'claude-opus-5-5': 0.05,
};

export function cacheReadMultFor(model: string | undefined | null): number {
  return (model && CACHE_READ_BY_MODEL[model]) || CACHE_READ;
}

const OVERRIDES: Record<string, ModelRate> = (() => {
  try {
    return process.env.PRICING_OVERRIDES ? JSON.parse(process.env.PRICING_OVERRIDES) : {};
  } catch {
    return {};
  }
})();

export const CACHE_WRITE_5M = 1.25;
export const CACHE_WRITE_1H = 2;
export const CACHE_READ = 0.1;

// Family fallback so a NEW model is priced by its tier instead of silently showing
// $0. An unknown id is almost certainly newer than everything in BASE, so each tier
// uses its newest generation's rate. Marked `estimated` so the UI can flag it.
const FAMILY: [RegExp, ModelRate][] = [
  [/haiku/i, { input: 0.1, output: 0.5 }],
  [/(fable|mythos)/i, { input: 10, output: 50 }],
  [/opus/i, { input: 4, output: 20 }],
  [/sonnet/i, { input: 2, output: 10 }],
];

export function rateFor(model: string | undefined | null): { rate: ModelRate; estimated: boolean } | null {
  if (!model) return null;
  if (OVERRIDES[model]) return { rate: OVERRIDES[model], estimated: false };
  if (BASE[model]) return { rate: BASE[model], estimated: false };
  for (const [re, rate] of FAMILY) if (re.test(model)) return { rate, estimated: true };
  return null; // e.g. "<synthetic>" — no real cost
}

export interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  /**
   * When the harness falls back to another model mid-turn, the top-level fields
   * reflect ONLY the final iteration; per-model usage lives here. Present ⇒ price
   * each iteration by its own model and ignore the (partial) top-level fields.
   */
  iterations?: Array<RawUsage & { model?: string }>;
}

export interface UsageDelta {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  costUsd: number;
  priced: boolean; // false when the model has no known rate at all (e.g. <synthetic>)
  estimated: boolean; // true when priced via family fallback (unknown exact rate)
}

/** Compute a per-message usage + cost delta from a raw usage object and its model. */
export function priceUsage(model: string | undefined | null, u: RawUsage): UsageDelta {
  // Model-fallback turns: sum each iteration priced at its own model. The top-level
  // fields describe only the last iteration, so we ignore them here.
  if (Array.isArray(u.iterations) && u.iterations.length) {
    return u.iterations
      .map((it) => priceOne(it.model ?? model, it))
      .reduce((a, d) => ({
        inputTokens: a.inputTokens + d.inputTokens,
        outputTokens: a.outputTokens + d.outputTokens,
        cacheReadTokens: a.cacheReadTokens + d.cacheReadTokens,
        cacheWrite5mTokens: a.cacheWrite5mTokens + d.cacheWrite5mTokens,
        cacheWrite1hTokens: a.cacheWrite1hTokens + d.cacheWrite1hTokens,
        costUsd: a.costUsd + d.costUsd,
        priced: a.priced && d.priced, // fully priced only if every iteration was
        estimated: a.estimated || d.estimated,
      }));
  }
  return priceOne(model, u);
}

/** Price a single usage object (no iterations) against one model's rate. */
function priceOne(model: string | undefined | null, u: RawUsage): UsageDelta {
  const input = u.input_tokens || 0;
  const output = u.output_tokens || 0;
  const cacheRead = u.cache_read_input_tokens || 0;
  const cw5m = u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens ?? 0;
  const cw1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;

  const found = rateFor(model);
  let cost = 0;
  if (found) {
    const rate = found.rate;
    cost =
      (input * rate.input +
        output * rate.output +
        cacheRead * rate.input * cacheReadMultFor(model) +
        cw5m * rate.input * CACHE_WRITE_5M +
        cw1h * rate.input * CACHE_WRITE_1H) /
      1_000_000;
  }

  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWrite5mTokens: cw5m,
    cacheWrite1hTokens: cw1h,
    costUsd: cost,
    priced: !!found,
    estimated: !!found && found.estimated,
  };
}
