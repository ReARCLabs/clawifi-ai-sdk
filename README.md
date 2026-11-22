# @clawifi/ai-sdk

[Clawifi](https://clawifi.dev/?utm_source=ai-sdk&utm_medium=integration&utm_campaign=ai-sdk-tools) tools for the [Vercel AI SDK](https://ai-sdk.dev): web search, page reading and structured extraction for your agents.

- `webSearch`: ranked web results with title, URL and snippet.
- `webFetch`: one page or PDF as clean markdown, or only the passages that answer a question.
- `extract`: structured fields from a page, with a confidence score. Deterministic, no LLM call.

Search and fetch work without an API key, so you can try the package before you sign up.

## Install

```bash
npm install @clawifi/ai-sdk ai zod
```

Works with AI SDK 6 and 7, zod 3.25+ or 4, and Node.js 20.3 or later.

## Usage

```ts
import { generateText, isStepCount } from 'ai';
import { clawifiTools } from '@clawifi/ai-sdk';

const { text } = await generateText({
  model: 'openai/gpt-5-mini',
  prompt: 'What changed in the latest Node.js release? Cite the pages you used.',
  tools: clawifiTools(),
  stopWhen: isStepCount(5),
});

console.log(text);
```

On AI SDK 6, use `stepCountIs(5)` in place of `isStepCount(5)`.

You can also pick the tools one by one and name them yourself:

```ts
import { extract, webFetch, webSearch } from '@clawifi/ai-sdk';

const tools = {
  webSearch: webSearch({ maxResults: 8 }),
  webFetch: webFetch({ maxCharacters: 10_000 }),
  extract: extract(),
};
```

## API key

```bash
export CLAWIFI_API_KEY=clawifi_live_...
```

A free account has 1,000 credits a month, no card needed: [get a key](https://clawifi.dev/?utm_source=ai-sdk&utm_medium=integration&utm_campaign=ai-sdk-tools). A search costs 1 credit, a page 1 credit (2 for a PDF of up to 50 pages), an extraction 1 credit. A page or extraction that plain HTTP cannot read is read in a browser and costs 3. A search that finds nothing and a page that is blocked or empty cost 0. Full table: [clawifi.dev/pricing](https://clawifi.dev/pricing).

Without a key, the tools use the keyless tier:

| | With a key | Without a key |
| --- | --- | --- |
| `webSearch` | up to 20 results, domain and time filters | 3 results, no filters |
| `webFetch` | full page | pages are cut at 20,000 characters |
| `extract` | yes | needs a key |
| Limits | your plan's | 12 calls a minute, 50 a day per address |

A keyless search result carries a `keyless.note` field, so the model knows the filters were not applied.

## Options

Every tool takes these:

| Option | Default | |
| --- | --- | --- |
| `apiKey` | `CLAWIFI_API_KEY` | Your Clawifi API key. |
| `baseUrl` | `CLAWIFI_API_BASE` or `https://api.clawifi.dev` | For a self-hosted Clawifi. |
| `timeoutMs` | `30000` | Request timeout. |
| `fetch` | global `fetch` | A custom `fetch`, for tests or proxies. |

`webSearch` also takes `maxResults` (1 to 20, default 5, used when the model does not ask for a number; values outside are clamped). `webFetch` also takes `maxCharacters` (default 20,000; longer pages are cut and marked `truncated: true`).

## What the model sees

| Tool | Input | Output |
| --- | --- | --- |
| `webSearch` | `query`, `maxResults?`, `includeDomains?`, `timeRange?` (`day`, `week`, `month`, `year`) | `{ query, results: [{ title, url, snippet, publishedAt? }] }` |
| `webFetch` | `url`, `query?` | `{ url, title?, markdown, contentStatus, publishedAt?, truncated }` |
| `extract` | `url`, `preset?` (`article`, `product`, `person`, `company`), `fields?` (`[{ name, type }]`) | `{ url, data, confidence, valid }` |

`contentStatus` is `ok`, `thin`, `blocked`, `needs_javascript` or `not_found`.

## Errors

A failed call throws a `ClawifiError` with `status`, `code` and `retryAfter` (seconds, on a rate limit). Inside `generateText` the AI SDK hands the message to the model as a tool error, so the model can retry or tell the user what is missing. API keys never appear in error messages.

## Development

```bash
npm install
npm run lint && npm run typecheck && npm test
npm run build
npm run test:live   # two real keyless calls (a search and a page); off by default
```

## License

MIT © ReARC Labs Inc.
