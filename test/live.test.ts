import { describe, expect, it, vi } from 'vitest';
import { webFetch, webSearch } from '../src/index';

// Two real keyless calls. Off unless CLAWIFI_LIVE=1 (npm run test:live); the keyless tier allows 50 calls a day.
describe.skipIf(process.env.CLAWIFI_LIVE !== '1')('live, keyless', () => {
  it('webSearch returns results without an API key', async () => {
    vi.stubEnv('CLAWIFI_API_KEY', '');
    vi.stubEnv('CLAWIFI_API_BASE', '');
    const tool = webSearch();
    const output = await tool.execute?.({ query: 'Vercel AI SDK documentation' }, { toolCallId: 'live', messages: [] } as never);
    vi.unstubAllEnvs();
    expect(output).toMatchObject({ query: 'Vercel AI SDK documentation' });
    const { results, keyless } = output as { results: Array<{ url: string }>; keyless?: unknown };
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.url).toMatch(/^https?:\/\//);
    expect(keyless).toBeDefined();
  }, 60_000);

  it('webFetch reads a page without an API key', async () => {
    vi.stubEnv('CLAWIFI_API_KEY', '');
    vi.stubEnv('CLAWIFI_API_BASE', '');
    const tool = webFetch();
    const output = (await tool.execute?.({ url: 'https://example.com/' }, { toolCallId: 'live', messages: [] } as never)) as { markdown: string; contentStatus: string };
    vi.unstubAllEnvs();
    expect(output.markdown).toContain('Example Domain');
    expect(typeof output.contentStatus).toBe('string');
  }, 60_000);
});
