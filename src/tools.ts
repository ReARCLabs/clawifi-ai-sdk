import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { ClawifiError, createClient, KEYLESS_DAILY_LIMIT, read, SIGNUP_URL, type ClawifiOptions } from './client';

/* ----------------------------------------------------------------------------------------------------------------
 * webSearch
 * ------------------------------------------------------------------------------------------------------------- */

const webSearchInput = z.object({
  query: z.string().min(1).max(500).describe('The search query. `site:example.com` limits it to one site.'),
  maxResults: z.number().int().min(1).max(20).optional().describe('How many results to return (1 to 20).'),
  includeDomains: z.array(z.string()).max(20).optional().describe('Only return results from these domains.'),
  timeRange: z.enum(['day', 'week', 'month', 'year']).optional().describe('Only return results from this period.'),
});

// Input types are written out, not inferred with z.infer, so the published .d.ts does not depend on the zod major
// the app uses. The `satisfies` checks on each inputSchema keep them in step with the schemas.
export interface WebSearchInput {
  query: string;
  maxResults?: number;
  includeDomains?: string[];
  timeRange?: 'day' | 'week' | 'month' | 'year';
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  /** ISO 8601 date, when the search engine gives one. */
  publishedAt?: string;
}

export interface WebSearchOutput {
  query: string;
  results: WebSearchResult[];
  /** Set when the call ran without an API key: at most 3 results, and `includeDomains` and `timeRange` are not applied. */
  keyless?: { note: string };
}

export interface WebSearchOptions extends ClawifiOptions {
  /** Results returned when the model does not ask for a number: 1 to 20, default 5. Values outside are clamped. */
  maxResults?: number;
}

/**
 * Web search for AI SDK agents, backed by Clawifi.
 *
 * With `CLAWIFI_API_KEY` a search costs 1 credit (0 when nothing is found). Without a key it runs on the keyless
 * tier: 3 results a search, 12 calls a minute and a daily cap per address, no domain or time filters.
 */
export function webSearch(options: WebSearchOptions = {}): Tool<WebSearchInput, WebSearchOutput> {
  const client = createClient(options);
  const defaultMax = clampResults(options.maxResults);
  return tool({
    description:
      'Search the web for current information. Returns ranked results with title, URL and snippet (no page text). Use webFetch to read a result.',
    inputSchema: webSearchInput satisfies z.ZodType<WebSearchInput>,
    execute: async ({ query, maxResults, includeDomains, timeRange }, { abortSignal }): Promise<WebSearchOutput> => {
      const max = maxResults ?? defaultMax;
      const payload = client.keyed
        ? await client.post(
            '/search/free',
            { query, max_results: max, ...(includeDomains?.length ? { include_domains: includeDomains } : {}), ...(timeRange ? { time_range: timeRange } : {}) },
            abortSignal,
          )
        : await client.keyless('search_free', { query, max_results: Math.min(max, 3) }, abortSignal);
      const results = read.array(payload.results).flatMap((row): WebSearchResult[] => {
        const item = read.record(row);
        const url = read.string(item?.url);
        if (!item || !url) return [];
        const publishedAt = read.string(item.published_at) ?? read.string(item.modified_at);
        return [{ title: read.string(item.title) ?? url, url, snippet: read.string(item.snippet) ?? '', ...(publishedAt ? { publishedAt } : {}) }];
      });
      return {
        query,
        results: results.slice(0, max),
        ...(client.keyed
          ? {}
          : { keyless: { note: `No API key: at most 3 results, no domain or time filters, ${dailyLimit(payload)} calls a day. Free key: ${SIGNUP_URL}` } }),
      };
    },
  });
}

/** The factory's default result count, as an integer from 1 to 20 (the range the input schema allows the model). */
function clampResults(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 5;
  return Math.min(20, Math.max(1, Math.trunc(value)));
}

/** The keyless daily cap the server reports with a result, or the package's constant when it does not. */
function dailyLimit(payload: Record<string, unknown>): number {
  const sent = read.record(payload.keyless)?.daily_limit;
  return typeof sent === 'number' && Number.isFinite(sent) && sent > 0 ? sent : KEYLESS_DAILY_LIMIT;
}

/* ----------------------------------------------------------------------------------------------------------------
 * webFetch
 * ------------------------------------------------------------------------------------------------------------- */

const KEYLESS_CUT_MARK = '[truncated in the playground preview]';

const webFetchInput = z.object({
  // a plain string, like the query: `format: uri` in a tool schema is refused by some model providers
  url: z.string().describe('The absolute http(s) URL of the page or PDF to read.'),
  query: z.string().max(500).optional().describe('Optional question. When set, only the passages that answer it are returned.'),
});

export interface WebFetchInput {
  url: string;
  query?: string;
}

export interface WebFetchOutput {
  url: string;
  title?: string;
  /** The page's main content as markdown. */
  markdown: string;
  /** `ok`, or why there was little to read: `thin`, `blocked`, `needs_javascript`, `not_found`. */
  contentStatus: string;
  publishedAt?: string;
  /** True when the markdown was cut to `maxCharacters`. */
  truncated: boolean;
}

export interface WebFetchOptions extends ClawifiOptions {
  /** Characters of markdown returned to the model. Longer pages are cut. Default 20000. */
  maxCharacters?: number;
}

/**
 * Reads one URL (page or PDF) as clean markdown, backed by Clawifi `POST /scrape`.
 *
 * With `CLAWIFI_API_KEY` a page costs 1 credit, 2 for a PDF of up to 50 pages, and 3 when plain HTTP fails and the
 * page is read in a browser (0 when the page is blocked or empty; see https://clawifi.dev/pricing). Without a key it
 * runs on the keyless tier, which cuts pages at 20,000 characters.
 */
export function webFetch(options: WebFetchOptions = {}): Tool<WebFetchInput, WebFetchOutput> {
  const client = createClient(options);
  const maxCharacters = options.maxCharacters ?? 20_000;
  return tool({
    description:
      'Read one web page or PDF and return its main content as markdown. Use it after webSearch, or when the user gives a URL. Pass query to get only the passages that answer a question.',
    inputSchema: webFetchInput satisfies z.ZodType<WebFetchInput>,
    execute: async ({ url, query }, { abortSignal }): Promise<WebFetchOutput> => {
      const body = { url, formats: ['markdown'], ...(query?.trim() ? { query: query.trim() } : {}) };
      const payload = client.keyed ? await client.post('/scrape', body, abortSignal) : await client.keyless('scrape_url', body, abortSignal);
      const markdown = read.record(payload.formats)?.markdown;
      if (typeof markdown !== 'string') {
        const first = read.record(read.array(payload.errors)[0]);
        throw new ClawifiError(`Clawifi could not read ${url}: ${read.string(first?.message) ?? 'no markdown was returned'}`, { code: read.string(first?.code) });
      }
      const metadata = read.record(payload.metadata);
      const title = read.string(metadata?.title);
      const publishedAt = read.string(payload.published_at);
      // the keyless tier cuts long pages itself and marks them
      const truncated = markdown.length > maxCharacters || markdown.endsWith(KEYLESS_CUT_MARK);
      return {
        url: read.string(payload.final_url) ?? url,
        ...(title ? { title } : {}),
        markdown: truncated ? `${markdown.slice(0, maxCharacters)}\n\n[truncated]` : markdown,
        contentStatus: read.string(payload.content_status) ?? 'ok',
        ...(publishedAt ? { publishedAt } : {}),
        truncated,
      };
    },
  });
}

/* ----------------------------------------------------------------------------------------------------------------
 * extract
 * ------------------------------------------------------------------------------------------------------------- */

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const extractInput = z.object({
  url: z.string().describe('The absolute http(s) URL of the page to extract from.'),
  preset: z.enum(['article', 'product', 'person', 'company']).optional().describe('A ready-made field set for a common page type.'),
  fields: z
    .array(
      z.object({
        name: z.string().describe('Field name: letters, digits and underscores, such as price or author_name.'),
        type: z.enum(['string', 'number', 'integer', 'boolean', 'url']).describe('Type of the value.'),
      }),
    )
    .max(30)
    .optional()
    .describe('Fields to extract when no preset fits. Give preset, fields, or both.'),
});

export interface ExtractInput {
  url: string;
  preset?: 'article' | 'product' | 'person' | 'company';
  fields?: Array<{ name: string; type: 'string' | 'number' | 'integer' | 'boolean' | 'url' }>;
}

export interface ExtractOutput {
  url: string;
  /** The extracted fields. A field that was not found is absent or null. */
  data: Record<string, unknown>;
  /** 0 to 1: how sure the extractor is, from the evidence it found on the page. */
  confidence: number;
  /** False when a required field is missing. */
  valid: boolean;
}

/**
 * Structured data from one URL, backed by Clawifi `POST /extract`. The extraction is deterministic (selectors,
 * structured data and patterns, no LLM) and costs 1 credit, or 3 when plain HTTP fails and the page is read in a
 * browser (see https://clawifi.dev/pricing). Needs `CLAWIFI_API_KEY`.
 */
export function extract(options: ClawifiOptions = {}): Tool<ExtractInput, ExtractOutput> {
  const client = createClient(options);
  return tool({
    description:
      'Extract structured fields from one web page: use a preset (article, product, person, company) or name the fields you need. Returns the values with a confidence score.',
    inputSchema: extractInput satisfies z.ZodType<ExtractInput>,
    execute: async ({ url, preset, fields }, { abortSignal }): Promise<ExtractOutput> => {
      if (!preset && !fields?.length) throw new ClawifiError('Give a preset or at least one field to extract.');
      const badName = fields?.find((field) => !FIELD_NAME.test(field.name))?.name;
      if (badName !== undefined) throw new ClawifiError(`Invalid field name "${badName}": use letters, digits and underscores, starting with a letter.`);
      const schema = Object.fromEntries((fields ?? []).map((field) => [field.name, { type: field.type }]));
      const payload = await client.post('/extract', { url, ...(preset ? { preset } : {}), ...(fields?.length ? { schema } : {}) }, abortSignal);
      return {
        url: read.string(payload.url) ?? url,
        data: read.record(payload.data) ?? {},
        confidence: typeof payload.confidence === 'number' ? payload.confidence : 0,
        valid: read.record(payload.validation)?.valid !== false,
      };
    },
  });
}

/* ----------------------------------------------------------------------------------------------------------------
 * clawifiTools
 * ------------------------------------------------------------------------------------------------------------- */

export type ClawifiToolsOptions = WebSearchOptions & WebFetchOptions;

/** The tool set returned by `clawifiTools()`. */
// a type alias, not an interface: an interface has no index signature and would not be assignable to the SDK's ToolSet
export type ClawifiTools = {
  webSearch: Tool<WebSearchInput, WebSearchOutput>;
  webFetch: Tool<WebFetchInput, WebFetchOutput>;
  extract: Tool<ExtractInput, ExtractOutput>;
};

/**
 * Every Clawifi tool, ready for `generateText({ tools: clawifiTools() })`.
 *
 * `webSearch` and `webFetch` work without an API key; `extract` answers with a "set CLAWIFI_API_KEY" error until
 * one is set.
 */
export function clawifiTools(options: ClawifiToolsOptions = {}): ClawifiTools {
  return { webSearch: webSearch(options), webFetch: webFetch(options), extract: extract(options) };
}
