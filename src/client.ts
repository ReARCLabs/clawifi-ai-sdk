declare const __CLAWIFI_AI_SDK_VERSION__: string;

export const VERSION: string = typeof __CLAWIFI_AI_SDK_VERSION__ === 'string' ? __CLAWIFI_AI_SDK_VERSION__ : '0.0.0';
export const DEFAULT_BASE_URL = 'https://api.clawifi.dev';
export const SIGNUP_URL = 'https://clawifi.dev/?utm_source=ai-sdk&utm_medium=integration&utm_campaign=ai-sdk-tools';

const KEY_HINT = `Set CLAWIFI_API_KEY (a free account has 1,000 credits a month: ${SIGNUP_URL}).`;

/** Options shared by every Clawifi tool in this package. */
export interface ClawifiOptions {
  /** Clawifi API key. Defaults to the `CLAWIFI_API_KEY` environment variable. Without one, the keyless tier is used. */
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
  /** True when an API key is set; false means calls go to the keyless tier. */
  readonly keyed: boolean;
  /** POST to a REST route with the API key. */
  post(path: string, body: Json, signal?: AbortSignal): Promise<Json>;
  /** Call a tool of the hosted MCP endpoint without a key (search_free, fetch_url, scrape_url, map_site). */
  keyless(tool: string, args: Json, signal?: AbortSignal): Promise<Json>;
}

export function createClient(options: ClawifiOptions = {}): ClawifiClient {
  const apiKey = cleanKey(options.apiKey ?? env('CLAWIFI_API_KEY'));
  const baseUrl = (options.baseUrl ?? env('CLAWIFI_API_BASE') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function send(path: string, body: Json, headers: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    const doFetch = options.fetch ?? globalThis.fetch;
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      return await doFetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': `clawifi-ai-sdk/${VERSION}`, ...headers },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = timeout.aborted ? `timed out after ${timeoutMs} ms` : error instanceof Error ? error.message : String(error);
      throw new ClawifiError(`Clawifi request to ${path} failed: ${reason}`);
    }
  }

  return {
    keyed: apiKey !== undefined,

    async post(path, body, signal) {
      if (!apiKey) throw new ClawifiError(`${path} needs a Clawifi API key. ${KEY_HINT}`, { status: 401 });
      const response = await send(path, body, { Accept: 'application/json', Authorization: `Bearer ${apiKey}` }, signal);
      const payload = await readJson(response);
      if (!response.ok) throw httpError(response, payload);
      return payload;
    },

    async keyless(tool, args, signal) {
      const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } };
      const response = await send('/mcp', rpc, { Accept: 'application/json, text/event-stream' }, signal);
      const payload = await readJson(response);
      if (response.status === 401) {
        // the hosted endpoint asks for sign-in once the address's keyless calls for the day are used up
        throw new ClawifiError(`Clawifi keyless limit reached (50 calls a day per address). ${KEY_HINT}`, { status: 401 });
      }
      if (!response.ok) throw httpError(response, payload);
      const rpcError = asRecord(payload.error);
      if (rpcError) throw new ClawifiError(`Clawifi keyless call failed: ${String(rpcError.message ?? 'unknown error')}`);
      const result = asRecord(payload.result) ?? {};
      const text = firstText(result.content);
      if (result.isError === true) {
        const wait = /retry_after=(\d+)/.exec(text)?.[1];
        // the server's own message already names the fix for a limit; add the key hint only when it does not
        const aboutLimit = /limit|api key/i.test(text) && !text.includes('CLAWIFI_API_KEY');
        throw new ClawifiError(`${text || 'Clawifi keyless call failed.'}${aboutLimit ? ` ${KEY_HINT}` : ''}`, wait ? { status: 429, retryAfter: Number(wait) } : {});
      }
      const structured = asRecord(result.structuredContent) ?? parseRecord(text);
      if (!structured) throw new ClawifiError('Clawifi keyless call returned no JSON result.');
      return structured;
    },
  };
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
  return text.replace(/\bBearer\s+\S+/gi, 'Bearer ***').replace(/clawifi_(live|test)_\w+/g, 'clawifi_$1_***');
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

function firstText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  for (const part of content) {
    const text = asRecord(part)?.text;
    if (typeof text === 'string') return text;
  }
  return '';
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
  const hint = response.status === 401 || response.status === 402 ? ` ${KEY_HINT}` : retryAfter ? ` Retry after ${retryAfter} s.` : '';
  return new ClawifiError(`Clawifi ${response.status}: ${message}${hint}`, {
    status: response.status,
    code: typeof error?.code === 'string' ? error.code : undefined,
    retryAfter,
  });
}

/** Read helpers for the loosely typed API payloads. */
export const read = {
  record: asRecord,
  string: (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined),
  array: (value: unknown): unknown[] => (Array.isArray(value) ? value : []),
};
