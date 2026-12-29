import { generateText, isStepCount } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClawifiError, clawifiTools, extract, webFetch, webSearch } from '../src/index';
import extractSuccess from './fixtures/extract.success.json';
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

  it('without a key: says a key is needed and sends nothing', async () => {
    const { fetch, calls } = mockFetch({ json: {} });
    for (const call of [run(webSearch({ fetch }), { query: 'x' }), run(webFetch({ fetch, apiKey: '  ' }), { url: 'https://example.com/' })]) {
      const error = (await call.catch((e: unknown) => e)) as ClawifiError;
      expect(error).toBeInstanceOf(ClawifiError);
      expect(error.status).toBe(401);
      expect(error.message).toContain('Set CLAWIFI_API_KEY (a free account has 1,000 credits a month');
    }
    expect(calls).toHaveLength(0);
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

  it.each([
    ['a 429 with a short wait', { status: 429, headers: { 'Retry-After': '0.01' }, json: { error: { code: 'rate_limited', message: 'Slow down' } } }],
    ['a gateway page', { status: 502, headers: { 'Retry-After': '0.01' }, json: '<html>' }],
    ['a 503', { status: 503, headers: { 'Retry-After': '0.01' }, json: { error: { code: 'busy', message: 'Busy' } } }],
    ['the first attempt still running', { status: 409, headers: { 'Retry-After': '0.01' }, json: { error: { code: 'idempotency_key_in_progress', message: 'Running' } } }],
  ])('%s is tried again with the same Idempotency-Key', async (_name, failure) => {
    const { fetch, calls } = mockFetch(failure, { json: searchSuccess });
    const tool = webSearch({ apiKey: 'k', fetch });
    expect(await run<{ results: unknown[] }>(tool, { query: 'x' })).toMatchObject({ results: [{ title: 'Example result' }] });
    await run(tool, { query: 'x' });
    const keys = calls.map((call) => call.headers['Idempotency-Key']);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]); // the next call is another call
  });

  it('gives up after three attempts, and never repeats a refusal or a page that took too long', async () => {
    const wait = { 'Retry-After': '0.01' };
    for (const [answer, attempts] of [
      [{ status: 503, headers: wait, json: {} }, 3],
      [{ status: 422, headers: wait, json: {} }, 1],
      [{ status: 504, headers: wait, json: { error: { code: 'fetch_timeout', message: 'Too slow' } } }, 1],
    ] as const) {
      const { fetch, calls } = mockFetch(answer);
      await expect(run(webSearch({ apiKey: 'k', fetch }), { query: 'x' })).rejects.toBeInstanceOf(ClawifiError);
      expect(calls).toHaveLength(attempts);
    }
  });

  it("the caller's abort ends the wait before a retry", async () => {
    const { fetch, calls } = mockFetch({ status: 503, headers: { 'Retry-After': '9' }, json: {} });
    const controller = new AbortController();
    const execute = webSearch({ apiKey: 'k', fetch }).execute as (input: unknown, options: unknown) => Promise<unknown>;
    setTimeout(() => controller.abort(new Error('stopped by caller')), 20);
    await expect(execute({ query: 'x' }, { toolCallId: 'c', messages: [], abortSignal: controller.signal })).rejects.toThrow('stopped by caller');
    expect(calls).toHaveLength(1);
  });

  it('a 402 names the pricing page, not the key', async () => {
    const { fetch } = mockFetch({ status: 402, json: { error: { code: 'insufficient_credits', message: 'needed 1, balance 0' } } });
    const error = (await run(webSearch({ apiKey: 'k', fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error.message).toContain('needed 1, balance 0 Add credits');
    expect(error.message).toContain('https://clawifi.dev/pricing');
    expect(error.message).not.toContain('CLAWIFI_API_KEY');
  });

  it('a failed search is an error; a search that found nothing is an empty list', async () => {
    const failed = mockFetch({ json: { success: false, results: [], errors: [{ code: 'free_search_provider_failed', message: 'No search engine answered' }] } });
    const error = (await run(webSearch({ apiKey: 'k', fetch: failed.fetch }), { query: 'x' }).catch((e: unknown) => e)) as ClawifiError;
    expect(error).toBeInstanceOf(ClawifiError);
    expect(error.message).toBe('Clawifi search failed: No search engine answered');
    expect(error.code).toBe('free_search_provider_failed');
    const page = mockFetch({ json: '<html>' });
    await expect(run(webSearch({ apiKey: 'k', fetch: page.fetch }), { query: 'x' })).rejects.toThrow(/no usable answer/);
    const nothing = mockFetch({ json: { success: true, results: [], errors: [] } });
    expect(await run(webSearch({ apiKey: 'k', fetch: nothing.fetch }), { query: 'x' })).toEqual({ query: 'x', results: [] });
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

  it('a failed extraction is an error, not an empty and valid answer', async () => {
    const { fetch } = mockFetch({ json: { success: false, data: {}, errors: [{ code: 'blocked', message: 'The site blocked the request' }] } });
    await expect(run(extract({ apiKey: 'k', fetch }), { url: 'https://example.com/', preset: 'article' })).rejects.toThrow(/extraction from https:\/\/example.com\/ failed: The site blocked/);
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
    const { fetch, calls } = mockFetch({ json: searchSuccess });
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
      tools: clawifiTools({ apiKey: 'k', fetch }),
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
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('https://example.com/result');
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
