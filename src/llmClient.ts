/**
 * Shared OpenAI Chat Completions client for the wine and meal-menu parsers:
 * model/effort resolution, strict JSON schema output, timeout, and retry.
 */
import type { JsonSchemaSpec } from './schemas.js';

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type LlmCallOptions = {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  reasoningEffort?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** Base backoff delay; tests set this to 0. */
  retryDelayMs?: number;
};

type CallConfig = LlmCallOptions & {
  defaultModel?: string;
  modelEnvVar?: string;
  schema?: JsonSchemaSpec;
};

export const DEFAULT_MODEL = 'gpt-6.1-terra';
export const DEFAULT_REASONING_EFFORT = 'medium';
const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
// Shut down (or shutting down by 2027-01-14) per
// https://developers.openai.com/api/docs/deprecations
const RETIRED_MODEL_RE = /^(gpt-4o(-mini)?|gpt-4\.1(-mini|-nano)?|gpt-5(-mini|-nano)?)(-\d{4}-\d{2}-\d{2})?$/;

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(message);
}

export function resolveModel(modelEnvVar?: string, explicit?: string): string {
  const requested =
    explicit?.trim() || (modelEnvVar ? process.env[modelEnvVar]?.trim() : '') || DEFAULT_MODEL;
  if (RETIRED_MODEL_RE.test(requested)) {
    warnOnce(
      `[llm] ${modelEnvVar ?? 'model'}=${requested} is retired or retiring; using ${DEFAULT_MODEL}.`
    );
    return DEFAULT_MODEL;
  }
  return requested;
}

/** e.g. MENU_PARSER_REASONING_EFFORT, then LLM_REASONING_EFFORT, then medium. */
export function resolveReasoningEffort(modelEnvVar?: string, explicit?: string): string {
  const specific = modelEnvVar?.replace(/_MODEL$/, '_REASONING_EFFORT');
  const requested = (
    explicit ||
    (specific ? process.env[specific] : '') ||
    process.env.LLM_REASONING_EFFORT ||
    DEFAULT_REASONING_EFFORT
  )
    .trim()
    .toLowerCase();
  if (EFFORTS.includes(requested)) return requested;
  warnOnce(`[llm] Unsupported reasoning effort "${requested}"; using ${DEFAULT_REASONING_EFFORT}.`);
  return DEFAULT_REASONING_EFFORT;
}

/** `message` is safe to show clients: it never contains the upstream body. */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
    /** Every further call would fail too (bad key, unknown model, no quota). */
    readonly fatal = false
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return process.env[name] && Number.isFinite(n) && n >= 0 ? n : fallback;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function attempt(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<{ content: string } | { error: LlmError; retryAfterMs?: number }> {
  let res: Response;
  let data: any;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) data = await res.json();
  } catch (err) {
    console.error('[llm] request error:', err instanceof Error ? err.message : err);
    const timedOut = (err as Error)?.name === 'TimeoutError';
    return {
      error: new LlmError(
        timedOut ? 'The AI model timed out.' : 'Could not reach the AI model.',
        undefined,
        true
      )
    };
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`[llm] upstream ${res.status}: ${body.slice(0, 500)}`);
    const quota = body.includes('insufficient_quota');
    const retryable = !quota && (res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500);
    const fatal = quota || [401, 403, 404].includes(res.status) || body.includes('model_not_found');
    const after = Number(res.headers?.get?.('retry-after'));
    return {
      error: new LlmError(`The AI model request failed (status ${res.status}).`, res.status, retryable, fatal),
      retryAfterMs: Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 30_000) : undefined
    };
  }
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === 'length') {
    return { error: new LlmError('The AI model response was cut off before it finished.') };
  }
  if (choice?.message?.refusal) {
    return { error: new LlmError('The AI model declined to read this content.') };
  }
  const content = choice?.message?.content;
  if (typeof content !== 'string') {
    return { error: new LlmError('The AI model returned an empty response.') };
  }
  return { content };
}

async function postChat(messages: unknown[], options: CallConfig): Promise<string> {
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new LlmError(
      'OPENAI_API_KEY is not set. Configure the environment variable to enable LLM extraction.',
      undefined,
      false,
      true
    );
  }
  const baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com').replace(/\/$/, '');
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  // No temperature: reasoning models reject it unless reasoning_effort is "none".
  const init: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: resolveModel(options.modelEnvVar, options.model),
      reasoning_effort: resolveReasoningEffort(options.modelEnvVar, options.reasoningEffort),
      response_format: options.schema
        ? { type: 'json_schema', json_schema: { ...options.schema, strict: true } }
        : { type: 'json_object' },
      messages
    })
  };
  const timeoutMs = options.timeoutMs ?? envInt('LLM_TIMEOUT_MS', 180_000);
  const maxRetries = options.maxRetries ?? envInt('LLM_MAX_RETRIES', 2);
  const baseDelay = options.retryDelayMs ?? 1000;

  for (let i = 0; ; i++) {
    const out = await attempt(`${baseUrl}/v1/chat/completions`, init, fetchFn, timeoutMs);
    if ('content' in out) return out.content;
    if (!out.error.retryable || i >= maxRetries) throw out.error;
    await sleep(out.retryAfterMs ?? baseDelay * 2 ** i * (1 + Math.random() / 2));
  }
}

export async function callOpenAiJson(messages: ChatMessage[], options: CallConfig = {}): Promise<string> {
  return postChat(messages, options);
}

export type VisionImage = {
  /** `data:image/...;base64,...` URL or absolute https URL. */
  url: string;
  detail?: 'low' | 'high' | 'auto';
};

export type VisionPromptInput = { system: string; userText: string; images: VisionImage[] };

export async function callOpenAiVisionJson(
  input: VisionPromptInput,
  options: CallConfig = {}
): Promise<string> {
  if (!input.images || input.images.length === 0) {
    throw new Error('callOpenAiVisionJson requires at least one image');
  }
  const content = [
    { type: 'text', text: input.userText },
    ...input.images.map((img) => ({
      type: 'image_url',
      image_url: img.detail ? { url: img.url, detail: img.detail } : { url: img.url }
    }))
  ];
  return postChat(
    [
      { role: 'system', content: input.system },
      { role: 'user', content }
    ],
    options
  );
}

export function parseLlmJson(raw: string): unknown {
  let trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  }
  return JSON.parse(trimmed);
}

export function coerceMoney(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v * 100) / 100;
  if (typeof v === 'string') {
    const cleaned = v.replace(/[^0-9.\-]/g, '');
    if (!cleaned) return null;
    const n = Number.parseFloat(cleaned);
    if (Number.isFinite(n)) return Math.round(n * 100) / 100;
  }
  return null;
}
