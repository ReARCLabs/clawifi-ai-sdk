declare const __CLAWIFI_AI_SDK_VERSION__: string;

export const VERSION: string = typeof __CLAWIFI_AI_SDK_VERSION__ === 'string' ? __CLAWIFI_AI_SDK_VERSION__ : '0.0.0';
export const DEFAULT_BASE_URL = 'https://api.clawifi.dev';
export const SIGNUP_URL = 'https://clawifi.dev/?utm_source=ai-sdk&utm_medium=integration&utm_campaign=ai-sdk-tools';

/** Keyless calls a day per address on the hosted endpoint. The only place this number lives; the server's own figure wins when it sends one. */
export const KEYLESS_DAILY_LIMIT = 50;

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
    keyed: apiKey !== undefined,

    async post(path, body, signal) {
      if (!apiKey) throw new ClawifiError(`${path} needs a Clawifi API key. ${KEY_HINT}`, { status: 401 });
      const { response, payload } = await send(path, body, { Accept: 'application/json', Authorization: `Bearer ${apiKey}` }, signal);
      if (!response.ok) throw httpError(response, payload);
      return payload;
    },

    async keyless(tool, args, signal) {
      const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } };
      const { response, payload } = await send('/mcp', rpc, { Accept: 'application/json, text/event-stream' }, signal);
      if (response.status === 401) {
        // the hosted endpoint asks for sign-in once the address's keyless calls for the day are used up
        // the server's text when it explains the limit; a bare auth challenge gets the package's own message
        const server = serverMessage(payload);
        const message = server && /limit|daily|per day/i.test(server) ? server : `Clawifi keyless limit reached (${KEYLESS_DAILY_LIMIT} calls a day per address).`;
        throw new ClawifiError(`${message}${message.includes('CLAWIFI_API_KEY') ? '' : ` ${KEY_HINT}`}`, { status: 401 });
      }
      if (!response.ok) throw httpError(response, payload);
      const rpcError = asRecord(payload.error);
      if (rpcError) throw keylessError(String(rpcError.message ?? 'unknown error'), 'Clawifi keyless call failed: ');
      const result = asRecord(payload.result) ?? {};
      const text = firstText(result.content);
      if (result.isError === true) throw keylessError(text);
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
  return text.replace(/\bBearer\s+\S+/gi, 'Bearer ***').replace(/clawifi_(live|test|oauthkey)_[\w-]+/g, 'clawifi_$1_***');
}

// "daily", "per day", "sign in": the address used up its calls for the day (also what a call that loses the race for
// the last one gets back, with HTTP 200 and no challenge)
const DAILY_LIMIT_TEXT = /\bdaily\b|\bper day\b|\bsign[ -]?in\b|\blog[ -]?in\b/i;
const RATE_LIMIT_TEXT = /rate[ _-]?limit|too many requests|\bper minute\b/i;

/** Turns a keyless tool or JSON-RPC error into a ClawifiError with the status the matching REST error would have. */
function keylessError(text: string, prefix = ''): ClawifiError {
  const wait = /retry_after=(\d+)/.exec(text)?.[1];
  const retryAfter = wait ? Number(wait) : undefined;
  const status = DAILY_LIMIT_TEXT.test(text) ? 401 : RATE_LIMIT_TEXT.test(text) ? 429 : undefined;
  // the server's own message already names the fix for a limit; add the key hint only when it does not
  const aboutLimit = (status !== undefined || /limit|api key/i.test(text)) && !text.includes('CLAWIFI_API_KEY');
  const message = text ? `${prefix}${text}` : 'Clawifi keyless call failed.';
  return new ClawifiError(`${message}${aboutLimit ? ` ${KEY_HINT}` : ''}`, {
    ...(status !== undefined ? { status } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  });
}

function serverMessage(payload: Json): string | undefined {
  const error = asRecord(payload.error);
  const candidates = [error?.message, payload.error_description, payload.detail, payload.message];
  const found = candidates.find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return found?.trim();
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
