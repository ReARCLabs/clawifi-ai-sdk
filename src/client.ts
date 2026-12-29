declare const __CLAWIFI_AI_SDK_VERSION__: string;

export const VERSION: string = typeof __CLAWIFI_AI_SDK_VERSION__ === 'string' ? __CLAWIFI_AI_SDK_VERSION__ : '0.0.0';
export const DEFAULT_BASE_URL = 'https://api.clawifi.dev';
export const SIGNUP_URL = 'https://clawifi.dev/?utm_source=ai-sdk&utm_medium=integration&utm_campaign=ai-sdk-tools';

const PRICING_URL = 'https://clawifi.dev/pricing';

const MAX_RETRIES = 2;
// a longer wait is left to the caller: the error carries it as retryAfter
const MAX_WAIT_SECONDS = 10;

const KEY_HINT = `Set CLAWIFI_API_KEY (a free account has 1,000 credits a month: ${SIGNUP_URL}).`;

/** Options shared by every Clawifi tool in this package. */
export interface ClawifiOptions {
  /** Clawifi API key. Defaults to the `CLAWIFI_API_KEY` environment variable. Every call needs one; a free account has 1,000 credits a month. */
  apiKey?: string;
  /** API base URL. Defaults to `CLAWIFI_API_BASE` or `https://api.clawifi.dev`. */
  baseUrl?: string;
  /** Request timeout in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** A `fetch` implementation to use instead of the global one (tests, proxies). */
  fetch?: typeof globalThis.fetch;
}

/** Thrown when Clawifi answers with an error. The AI SDK passes its message to the model as a tool error. */
export class ClawifiError extends Error {
  /** HTTP status of the answer, when there was one. */
  readonly status: number | undefined;
  /** Clawifi error code, such as `rate_limited` or `validation_error`. */
  readonly code: string | undefined;
  /** Seconds to wait before a retry can work, when Clawifi says so. */
  readonly retryAfter: number | undefined;

  constructor(message: string, info: { status?: number; code?: string; retryAfter?: number } = {}) {
    super(redact(message));
    this.name = 'ClawifiError';
    this.status = info.status;
    this.code = info.code;
    this.retryAfter = info.retryAfter;
  }
}

type Json = Record<string, unknown>;

export interface ClawifiClient {
  /** POST to a REST route with the API key. */
  post(path: string, body: Json, signal?: AbortSignal): Promise<Json>;
}

export function createClient(options: ClawifiOptions = {}): ClawifiClient {
  const apiKey = cleanKey(options.apiKey ?? env('CLAWIFI_API_KEY'));
  const baseUrl = (options.baseUrl ?? env('CLAWIFI_API_BASE') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 30_000;

  // the body is read inside the same try as the fetch, so a timeout while reading it is a ClawifiError too
  async function send(path: string, body: Json, headers: Record<string, string>, signal?: AbortSignal): Promise<{ response: Response; payload: Json }> {
    const doFetch = options.fetch ?? globalThis.fetch;
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const response = await doFetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': `clawifi-ai-sdk/${VERSION}`, ...headers },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      return { response, payload: await readJson(response) };
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = timeout.aborted ? `timed out after ${timeoutMs} ms` : error instanceof Error ? error.message : String(error);
      throw new ClawifiError(`Clawifi request to ${path} failed: ${reason}`);
    }
  }

  return {
    async post(path, body, signal) {
      if (!apiKey) throw new ClawifiError(`${path} needs a Clawifi API key. ${KEY_HINT}`, { status: 401 });
      // one Idempotency-Key for every attempt: the API runs and bills the call once and answers a repeat with that answer
      const headers = { Accept: 'application/json', Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': globalThis.crypto.randomUUID() };
      for (let attempt = 0; ; attempt += 1) {
        const { response, payload } = await send(path, body, headers, signal);
        if (response.ok) return payload;
        const error = httpError(response, payload);
        const wait = error.retryAfter ?? 0.5 * 2 ** attempt;
        if (attempt >= MAX_RETRIES || wait > MAX_WAIT_SECONDS || !isTemporary(error)) throw error;
        await pause(wait * 1000, signal);
      }
    },
  };
}

function isTemporary(error: ClawifiError): boolean {
  if (error.code === 'idempotency_key_in_progress') return true; // an earlier attempt still runs there
  // a 504 of the API itself (it has a code) means the page took too long, and would again
  return error.status === 429 || error.status === 502 || error.status === 503 || (error.status === 504 && !error.code);
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function env(name: string): string | undefined {
  const value = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  return value?.trim() ? value.trim() : undefined;
}

function cleanKey(key: string | undefined): string | undefined {
  const value = key?.trim();
  if (!value) return undefined;
  // a key with whitespace or non-ASCII characters would break the Authorization header
  if (!/^[\x21-\x7e]+$/.test(value)) throw new ClawifiError('The Clawifi API key contains whitespace or non-ASCII characters; check CLAWIFI_API_KEY.');
  return value;
}

function redact(text: string): string {
  return text.replace(/\bBearer\s+\S+/gi, 'Bearer ***').replace(/clawifi_(live|test|oauthkey)_[\w-]+/g, 'clawifi_$1_***');
}

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function parseRecord(text: string): Json | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

async function readJson(response: Response): Promise<Json> {
  return parseRecord(await response.text()) ?? {};
}

function httpError(response: Response, payload: Json): ClawifiError {
  const error = asRecord(payload.error);
  const details = asRecord(error?.details);
  const message = typeof error?.message === 'string' ? error.message : typeof payload.detail === 'string' ? payload.detail : response.statusText || 'request failed';
  const header = Number(response.headers.get('Retry-After'));
  const retryAfter = Number.isFinite(header) && header > 0 ? header : typeof details?.retry_after === 'number' ? details.retry_after : undefined;
  const hint = response.status === 401 ? ` ${KEY_HINT}` : response.status === 402 ? ` Add credits or change the plan: ${PRICING_URL}` : retryAfter ? ` Retry after ${retryAfter} s.` : '';
  return new ClawifiError(`Clawifi ${response.status}: ${message}${hint}`, {
    status: response.status,
    code: typeof error?.code === 'string' ? error.code : undefined,
    retryAfter,
  });
}

/** Throws when a 200 answer says the work failed: an empty result would tell the model that there is nothing to find. */
export function assertWorked(payload: Json, what: string): void {
  if (payload.success === true) return;
  const first = asRecord(read.array(payload.errors)[0]);
  const reason = read.string(first?.message) ?? read.string(first?.code) ?? 'no usable answer';
  throw new ClawifiError(`Clawifi ${what} failed: ${reason}`, { code: read.string(first?.code) });
}

/** Read helpers for the loosely typed API payloads. */
export const read = {
  record: asRecord,
  string: (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined),
  array: (value: unknown): unknown[] => (Array.isArray(value) ? value : []),
};
