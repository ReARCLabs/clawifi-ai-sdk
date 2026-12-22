import { describe, expect, it } from 'vitest';
import { webFetch, webSearch } from '../src/index';

// Two real calls with the CLAWIFI_API_KEY of the shell (2 credits). Off unless CLAWIFI_LIVE=1 (npm run test:live).
describe.skipIf(process.env.CLAWIFI_LIVE !== '1')('live', () => {
  it('webSearch returns results', async () => {
    const output = await webSearch().execute?.({ query: 'Vercel AI SDK documentation' }, { toolCallId: 'live', messages: [] } as never);
    const { results } = output as { results: Array<{ url: string }> };
    expect(results[0]?.url).toMatch(/^https?:\/\//);
  }, 60_000);

  it('webFetch reads a page', async () => {
    const output = (await webFetch().execute?.({ url: 'https://example.com/' }, { toolCallId: 'live', messages: [] } as never)) as { markdown: string };
    expect(output.markdown).toContain('Example Domain');
  }, 60_000);
});
