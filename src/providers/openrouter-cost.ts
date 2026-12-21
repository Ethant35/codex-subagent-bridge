/**
 * Actual-cost check through OpenRouter's generation endpoint:
 *   GET https://openrouter.ai/api/v1/generation?id=<generation id>  ->  { data: { total_cost } }
 * Checked against https://openrouter.ai/docs/api/api-reference/generations/get-generation (2026-12-06).
 * The lookup is free metadata, never retried as inference, and never fails a run.
 * Any request whose actual cost cannot be confirmed makes the total unknown (null), never zero.
 */
const ENDPOINT = 'https://openrouter.ai/api/v1/generation';
const GENERATION_ID = /^gen-[0-9A-Za-z-]{1,124}$/;
const RETRYABLE = new Set([404, 408, 425, 429, 500, 502, 503, 504, 524, 529]);
const MAX_BODY = 1_000_000;

export interface GenerationCharge { id: string | null; reportedUsd: number | null }
export interface GenerationCheck extends GenerationCharge { actualUsd: number | null; lookup: 'ok' | 'failed' | 'no-id' | 'pending' }
export interface CostCheck {
  source: 'openrouter-generation';
  /** Sum of costs reported in completion responses; null when any is missing. */
  reportedUsd: number | null;
  /** Sum of total_cost from the generation endpoint; null when any lookup failed. */
  actualUsd: number | null;
  status: 'matched' | 'differs' | 'unknown';
  generations: GenerationCheck[];
  checkedAt: string;
}

export interface CostLookupOptions { timeoutMs?: number; retryDelaysMs?: number[] }

const usd = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

async function lookup(id: string, key: string, signal: AbortSignal, delays: number[]): Promise<number | null> {
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) return null;
    let status: number;
    try {
      const response = await fetch(`${ENDPOINT}?id=${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${key}` }, signal, redirect: 'error' });
      status = response.status;
      if (response.ok) {
        const text = await response.text();
        if (text.length > MAX_BODY) return null;
        const body = JSON.parse(text) as { data?: { id?: unknown; total_cost?: unknown } };
        if (body?.data?.id !== undefined && body.data.id !== id) return null;
        return usd(body?.data?.total_cost);
      }
      await response.body?.cancel();
    } catch {
      return null; // connection failure, malformed body or deadline: report unknown
    }
    // Generation stats can lag the completion, so a short-lived 404 is retried.
    if (attempt >= delays.length || !RETRYABLE.has(status)) return null;
    const wait = delays[attempt]!;
    const done = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(true); }, wait);
      const stop = () => { clearTimeout(timer); resolve(false); };
      signal.addEventListener('abort', stop, { once: true });
    });
    if (!done) return null;
  }
}

/** The value stored before a lookup ends. If the process stops first, the actual cost stays unknown. */
export function pendingCostCheck(charges: GenerationCharge[]): CostCheck {
  return summarize(charges.map(charge => ({ ...charge, actualUsd: null, lookup: 'pending' })));
}

export async function checkActualCost(charges: GenerationCharge[], key: string | undefined, options: CostLookupOptions = {}): Promise<CostCheck> {
  // A referenced timer (unlike AbortSignal.timeout) keeps the deadline alive even when nothing else holds the event loop.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs ?? 10_000);
  const delays = options.retryDelaysMs ?? [500, 1000, 2000, 3000];
  const generations: GenerationCheck[] = [];
  const seen = new Set<string>();
  try {
    for (const charge of charges) {
      if (!charge.id || !GENERATION_ID.test(charge.id) || !key) { generations.push({ ...charge, actualUsd: null, lookup: 'no-id' }); continue; }
      // Two requests cannot share one generation. Counting it twice, or once, would be a guess.
      const actualUsd = seen.has(charge.id) ? null : await lookup(charge.id, key, deadline.signal, delays);
      seen.add(charge.id);
      generations.push({ ...charge, actualUsd, lookup: actualUsd === null ? 'failed' : 'ok' });
    }
  } finally { clearTimeout(timer); }
  return summarize(generations);
}

function summarize(generations: GenerationCheck[]): CostCheck {
  const sum = (values: Array<number | null>) => values.some(v => v === null) ? null : values.reduce<number>((a, v) => a + v!, 0);
  const reportedUsd = sum(generations.map(g => g.reportedUsd));
  const actualUsd = generations.length ? sum(generations.map(g => g.actualUsd)) : null;
  const status = actualUsd === null || reportedUsd === null ? 'unknown' : Math.abs(actualUsd - reportedUsd) <= 1e-9 ? 'matched' : 'differs';
  return { source: 'openrouter-generation', reportedUsd, actualUsd, status, generations, checkedAt: new Date().toISOString() };
}
