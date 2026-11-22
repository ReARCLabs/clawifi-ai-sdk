import { generateText, isStepCount } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClawifiError, clawifiTools, extract, webFetch, webSearch } from '../src/index';
import extractSuccess from './fixtures/extract.success.json';
import mcpSearch from './fixtures/mcp-search-free.json';
import rest401 from './fixtures/rest-401.json';
import scrapeError from './fixtures/scrape.error.json';
import scrapeSuccess from './fixtures/scrape.success.json';
import searchSuccess from './fixtures/search_free.success.json';

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

/** A fetch that answers from a queue and records what was sent. Nothing in this file touches the network. */
function mockFetch(...answers: Array<{ status?: number; json: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = answers[Math.min(calls.length, answers.length - 1)];
    calls.push({ url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(answer?.json), { status: answer?.status ?? 200, headers: answer?.headers });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

/** Runs a tool the way the SDK does, without a model. */
function run<O = unknown>(t: { execute?: unknown }, input: unknown): Promise<O> {
  const execute = t.execute as (input: unknown, options: unknown) => unknown;
  return Promise.resolve().then(() => execute(input, { toolCallId: 'call_1', messages: [] })) as Promise<O>;
}

beforeEach(() => {
  // the developer's shell may hold a real key or another base URL: tests never see them
  vi.stubEnv('CLAWIFI_API_KEY', '');
  vi.stubEnv('CLAWIFI_API_BASE', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('webSearch', () => {
  it('with a key: POST /search/free with Bearer auth, filters and a clean User-Agent', async () => {
    const { fetch, calls } = mockFetch({ json: searchSuccess });
    const output = await run(webSearch({ apiKey: 'clawifi_test_abc', fetch }), { query: 'agent memory', includeDomains: ['example.com'], timeRange: 'week' });
    expect(calls[0]?.url).toBe('https://api.clawifi.dev/search/free');
    expect(calls[0]?.headers.Authorization).toBe('Bearer clawifi_test_abc');
    expect(calls[0]?.headers['User-Agent']).toMatch(/^clawifi-ai-sdk\/\d+\.\d+\.\d+$/);
    expect(calls[0]?.body).toEqual({ query: 'agent memory', max_results: 5, include_domains: ['example.com'], time_range: 'week' });
    expect(output).toEqual({ query: 'agent memory', results: [{ title: 'Example result', url: 'https://example.com/result', snippet: 'Example public search result.' }] });
  });

  it('reads the key from CLAWIFI_API_KEY and the base URL from CLAWIFI_API_BASE', async () => {
    vi.stubEnv('CLAWIFI_API_KEY', ' clawifi_test_env ');
    vi.stubEnv('CLAWIFI_API_BASE', 'https://api.example.test/');
    const { fetch, calls } = mockFetch({ json: searchSuccess });
    await run(webSearch({ fetch }), { query: 'x' });
    expect(calls[0]?.url).toBe('https://api.example.test/search/free');
    expect(calls[0]?.headers.Authorization).toBe('Bearer clawifi_test_env');
  });

  it('without a key: one stateless tools/call to /mcp, no Authorization, results marked keyless', async () => {
    const { fetch, calls } = mockFetch({ json: mcpSearch });
    const output = await run<{ results: unknown[]; keyless?: { note: string } }>(webSearch({ fetch }), { query: 'Vercel AI SDK tools registry', maxResults: 10, timeRange: 'day' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.clawifi.dev/mcp');
    expect(calls[0]?.headers.Authorization).toBeUndefined();
    expect(calls[0]?.body).toEqual({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_free', arguments: { query: 'Vercel AI SDK tools registry', max_results: 3 } } });
    expect(output.results).toHaveLength(3);
    expect(output.results[0]).toEqual({ title: 'AI SDK Tools Registry', url: 'https://ai-sdk.dev/resources/tools', snippet: 'Add powerful functionality to your agents with just a few lines of code.' });
    expect(output.keyless?.note).toContain('utm_source=ai-sdk');
    expect(output.keyless?.note).toContain('50 calls a day');
  });

  it('without a key: falls back to the text content when structuredContent is absent', async () => {
    const result = { isError: false, content: mcpSearch.result.content };
    const { fetch } = mockFetch({ json: { ...mcpSearch, result } });
    const output = await run<{ results: unknown[] }>(webSearch({ fetch }), { query: 'x' });
    expect(output.results).toHaveLength(3);
  });

  it('without a key: a tool error carries retry_after and the signup link', async () => {
    const { fetch } = mockFetch({ json: { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Keyless limit reached (Demo rate limit exceeded) retry_after=41' }] } } });
    const error = await run(webSearch({ fetch }), { query: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClawifiError);
    expect((error as ClawifiError).retryAfter).toBe(41);
    expect((error as ClawifiError).message).toContain('CLAWIFI_API_KEY');
    expect((error as ClawifiError).status).toBe(429);
  });

  it('without a key: the sign-in challenge (401) becomes a daily-limit error', async () => {
    const { fetch } = mockFetch({ status: 401, json: {} });
    const error = (await run(webSearch({ fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/keyless limit reached \(50 calls a day per address\)/);
    expect(error.message).toContain('CLAWIFI_API_KEY');
  });

  it('without a key: a 401 whose body explains the limit uses the server text', async () => {
    const { fetch } = mockFetch({ status: 401, json: { error: { message: 'Keyless daily limit of 40 calls reached for this address.' } } });
    const error = (await run(webSearch({ fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.status).toBe(401);
    expect(error.message).toContain('daily limit of 40 calls');
    expect(error.message).not.toContain('50 calls');
  });

  it('without a key: losing the race for the last call of the day (tool error, HTTP 200) is a 401', async () => {
    const text = 'Keyless daily limit reached for this address. Sign in for more.';
    const { fetch } = mockFetch({ json: { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text }] } } });
    const error = (await run(webSearch({ fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error).toBeInstanceOf(ClawifiError);
    expect(error.status).toBe(401);
    expect(error.message).toContain(text);
    expect(error.message).toContain('CLAWIFI_API_KEY');
  });

  it('without a key: losing the race as a JSON-RPC error is a 401 too', async () => {
    const { fetch } = mockFetch({ json: { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Daily keyless quota used up; sign in to continue' } } });
    const error = (await run(webFetch({ fetch }), { url: 'https://example.com/' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/^Clawifi keyless call failed: Daily keyless quota used up/);
  });

  it('without a key: retry_after on an error that is not a rate limit keeps retryAfter but gets no 429', async () => {
    const { fetch } = mockFetch({ json: { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Upstream search engine unavailable retry_after=5' }] } } });
    const error = (await run(webSearch({ fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.retryAfter).toBe(5);
    expect(error.status).toBeUndefined();
    expect(error.message).not.toContain('CLAWIFI_API_KEY');
  });

  it('without a key: the keyless note uses the daily limit the server reports', async () => {
    const structuredContent = { ...mcpSearch.result.structuredContent, keyless: { daily_limit: 30 } };
    const { fetch } = mockFetch({ json: { jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent } } });
    const output = await run<{ keyless?: { note: string } }>(webSearch({ fetch }), { query: 'x' });
    expect(output.keyless?.note).toContain('30 calls a day');
  });

  it('a 401 from the API names the fix and never echoes the key', async () => {
    const { fetch } = mockFetch({ status: 401, json: rest401 });
    const error = (await run(webSearch({ apiKey: 'clawifi_live_secret123', fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.status).toBe(401);
    expect(error.code).toBe('http_error');
    expect(error.message).toContain('Invalid API key');
    expect(error.message).toContain('CLAWIFI_API_KEY');
    expect(error.message).not.toContain('secret123');
  });

  it('a 429 exposes Retry-After', async () => {
    const { fetch } = mockFetch({ status: 429, headers: { 'Retry-After': '12' }, json: { error: { code: 'rate_limited', message: 'Rate limit reached' } } });
    const error = (await run(webSearch({ apiKey: 'k', fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.retryAfter).toBe(12);
    expect(error.message).toContain('Retry after 12 s');
  });

  it('a network failure becomes a ClawifiError', async () => {
    const fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;
    await expect(run(webSearch({ apiKey: 'k', fetch }), { query: 'x' })).rejects.toThrow(/Clawifi request to \/search\/free failed: fetch failed/);
  });

  it('redacts hyphenated keys and OAuth keys that an error message echoes', async () => {
    const echo = 'Invalid API key clawifi_live_abc-SECRETPART and clawifi_oauthkey_xyz-OAUTHPART and clawifi_test_t_1-TESTPART';
    const { fetch } = mockFetch({ status: 401, json: { error: { code: 'http_error', message: echo } } });
    const error = (await run(webSearch({ apiKey: 'clawifi_live_abc-SECRETPART', fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.message).toContain('clawifi_live_***');
    expect(error.message).toContain('clawifi_oauthkey_***');
    expect(error.message).toContain('clawifi_test_***');
    expect(error.message).not.toMatch(/SECRETPART|OAUTHPART|TESTPART|abc|xyz/);
  });

  it('clamps the factory maxResults to 1..20', async () => {
    for (const [given, sent] of [[100, 20], [0, 1], [-3, 1], [7.9, 7], [Number.NaN, 5]] as const) {
      const { fetch, calls } = mockFetch({ json: searchSuccess });
      await run(webSearch({ apiKey: 'k', fetch, maxResults: given }), { query: 'x' });
      expect(calls[0]?.body.max_results).toBe(sent);
    }
  });

  it('a timeout while the body is read becomes a ClawifiError timeout', async () => {
    const fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      // headers arrive at once; the body never does, so only the timeout can end text()
      const response = new Response('{}', { status: 200 });
      Object.defineProperty(response, 'text', {
        value: () => new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      });
      return response;
    }) as unknown as typeof globalThis.fetch;
    const error = await run(webSearch({ apiKey: 'k', fetch, timeoutMs: 20 }), { query: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClawifiError);
    expect((error as ClawifiError).message).toMatch(/Clawifi request to \/search\/free failed: timed out after 20 ms/);
  });

  it("the caller's own abort during the body read is passed through, not wrapped", async () => {
    const controller = new AbortController();
    const fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      const response = new Response('{}', { status: 200 });
      Object.defineProperty(response, 'text', {
        value: () => {
          setTimeout(() => controller.abort(new Error('stopped by caller')), 5);
          return new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        },
      });
      return response;
    }) as unknown as typeof globalThis.fetch;
    const execute = webSearch({ apiKey: 'k', fetch, timeoutMs: 10_000 }).execute as (input: unknown, options: unknown) => Promise<unknown>;
    const error = await execute({ query: 'x' }, { toolCallId: 'call_1', messages: [], abortSignal: controller.signal }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ClawifiError);
    expect((error as Error).message).toBe('stopped by caller');
  });

  it('refuses a key with whitespace before anything is sent', () => {
    expect(() => webSearch({ apiKey: 'bad key' })).toThrow(ClawifiError);
  });
});

describe('webFetch', () => {
  it('with a key: POST /scrape for markdown', async () => {
    const { fetch, calls } = mockFetch({ json: scrapeSuccess });
    const output = await run(webFetch({ apiKey: 'k', fetch }), { url: 'https://example.com/', query: ' what is this? ' });
    expect(calls[0]?.url).toBe('https://api.clawifi.dev/scrape');
    expect(calls[0]?.body).toEqual({ url: 'https://example.com/', formats: ['markdown'], query: 'what is this?' });
    expect(output).toEqual({ url: 'https://example.com/', title: 'Example Domain', markdown: '# Example Domain', contentStatus: 'ok', truncated: false });
  });

  it('without a key: scrape_url over /mcp', async () => {
    const { fetch, calls } = mockFetch({ json: { jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent: { ...scrapeSuccess, keyless: { daily_limit: 50 } } } } });
    const output = await run<{ markdown: string }>(webFetch({ fetch }), { url: 'https://example.com/' });
    expect(calls[0]?.url).toBe('https://api.clawifi.dev/mcp');
    expect(calls[0]?.body.params).toEqual({ name: 'scrape_url', arguments: { url: 'https://example.com/', formats: ['markdown'] } });
    expect(output.markdown).toBe('# Example Domain');
  });

  it('without a key: a page the keyless tier cut is reported as truncated', async () => {
    const markdown = 'long page\n\n[truncated in the playground preview]';
    const { fetch } = mockFetch({ json: { jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent: { ...scrapeSuccess, formats: { markdown } } } } });
    const output = await run<{ truncated: boolean }>(webFetch({ fetch }), { url: 'https://example.com/' });
    expect(output.truncated).toBe(true);
  });

  it('without a key: an error that is not about a limit gets no key hint', async () => {
    const { fetch } = mockFetch({ json: { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'The target URL is not allowed.' }] } } });
    const error = (await run(webFetch({ fetch }), { url: 'http://127.0.0.1/' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.message).toBe('The target URL is not allowed.');
  });

  it('cuts long pages to maxCharacters and says so', async () => {
    const { fetch } = mockFetch({ json: { ...scrapeSuccess, formats: { markdown: 'x'.repeat(50) } } });
    const output = await run<{ markdown: string; truncated: boolean }>(webFetch({ apiKey: 'k', fetch, maxCharacters: 10 }), { url: 'https://example.com/' });
    expect(output.truncated).toBe(true);
    expect(output.markdown).toBe(`${'x'.repeat(10)}\n\n[truncated]`);
  });

  it('throws when the page gave no markdown', async () => {
    const { fetch } = mockFetch({ json: { ...scrapeSuccess, success: false, formats: {}, errors: [{ code: 'blocked', message: 'The site blocked the request' }] } });
    await expect(run(webFetch({ apiKey: 'k', fetch }), { url: 'https://example.com/' })).rejects.toThrow(/could not read https:\/\/example.com\/: The site blocked the request/);
  });

  it('maps an API validation error', async () => {
    const { fetch } = mockFetch({ status: 422, json: scrapeError });
    const error = (await run(webFetch({ apiKey: 'k', fetch }), { url: 'https://example.com/' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.code).toBe('validation_error');
    expect(error.message).toBe('Clawifi 422: scrape request is invalid');
  });
});

describe('extract', () => {
  it('with a key: POST /extract with a preset and a field schema', async () => {
    const { fetch, calls } = mockFetch({ json: extractSuccess });
    const output = await run(extract({ apiKey: 'k', fetch }), { url: 'https://example.com/product', preset: 'product', fields: [{ name: 'title', type: 'string' }] });
    expect(calls[0]?.url).toBe('https://api.clawifi.dev/extract');
    expect(calls[0]?.body).toEqual({ url: 'https://example.com/product', preset: 'product', schema: { title: { type: 'string' } } });
    expect(output).toEqual({ url: 'https://example.com/product', data: { title: 'Example Product' }, confidence: 0.95, valid: true });
  });

  it('without a key: says a key is needed and sends nothing', async () => {
    const { fetch, calls } = mockFetch({ json: {} });
    await expect(run(extract({ fetch }), { url: 'https://example.com/', preset: 'article' })).rejects.toThrow(/\/extract needs a Clawifi API key/);
    expect(calls).toHaveLength(0);
  });

  it('refuses a field name the API would refuse, before anything is sent', async () => {
    const { fetch, calls } = mockFetch({ json: {} });
    await expect(run(extract({ apiKey: 'k', fetch }), { url: 'https://example.com/', fields: [{ name: 'unit price', type: 'number' }] })).rejects.toThrow(/Invalid field name "unit price"/);
    expect(calls).toHaveLength(0);
  });

  it('needs a preset or fields', async () => {
    const { fetch, calls } = mockFetch({ json: {} });
    await expect(run(extract({ apiKey: 'k', fetch }), { url: 'https://example.com/' })).rejects.toThrow(/preset or at least one field/);
    expect(calls).toHaveLength(0);
  });
});

describe('with the AI SDK', () => {
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };

  it('generateText calls webSearch and gives its result back to the model (the registry example, with a mock model)', async () => {
    const { fetch, calls } = mockFetch({ json: mcpSearch });
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'webSearch', input: JSON.stringify({ query: 'Vercel AI SDK tools registry' }) }],
          finishReason: { unified: 'tool-calls', raw: undefined },
          usage,
          warnings: [],
        },
        { content: [{ type: 'text', text: 'The registry lives at ai-sdk.dev/resources/tools.' }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] },
      ],
    });
    const { text, steps } = await generateText({
      model,
      prompt: 'Where is the AI SDK tools registry?',
      tools: clawifiTools({ fetch }),
      stopWhen: isStepCount(3),
    });
    expect(text).toBe('The registry lives at ai-sdk.dev/resources/tools.');
    expect(calls).toHaveLength(1);
    expect(steps).toHaveLength(2);
    // the model was offered all three tools, with JSON schemas built from the zod input schemas
    const offered = model.doGenerateCalls[0]?.tools?.map((t) => t.name);
    expect(offered).toEqual(['webSearch', 'webFetch', 'extract']);
    // no `format` or `pattern` keywords: some providers refuse tool schemas that carry them
    expect(JSON.stringify(model.doGenerateCalls[0]?.tools)).not.toMatch(/"(format|pattern)"/);
    // the second call carries the tool result
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('https://ai-sdk.dev/resources/tools');
  });

  it('a failing tool reaches the model as a tool error, not a crash', async () => {
    const { fetch } = mockFetch({ json: {} });
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'extract', input: JSON.stringify({ url: 'https://example.com/', preset: 'article' }) }],
          finishReason: { unified: 'tool-calls', raw: undefined },
          usage,
          warnings: [],
        },
        { content: [{ type: 'text', text: 'I need an API key for that.' }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] },
      ],
    });
    const { text } = await generateText({ model, prompt: 'Extract it', tools: clawifiTools({ fetch }), stopWhen: isStepCount(3) });
    expect(text).toBe('I need an API key for that.');
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('needs a Clawifi API key');
  });
});
