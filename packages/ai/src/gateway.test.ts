import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Connections, PRESETS, type Roles, familyOf, familyWarning } from './catalog.ts';
import { GatewayError, OpenedPage, createGateway, openedPages } from './gateway.ts';
import { testConnection } from './probe.ts';
import { recordedGateway } from './recorded.ts';

type Seen = { url: string; headers: Record<string, string>; body: unknown };
type Reply = { status?: number; json: unknown } | 'network-error';

function fakeFetch(reply: (request: Seen) => Reply) {
  const seen: Seen[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const request = { url, headers, body };
    seen.push(request);
    const answer = reply(request);
    if (answer === 'network-error') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(answer.json), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch: fetch as typeof globalThis.fetch, seen };
}

const json = (value: unknown) => JSON.stringify(value);
const claude = (text: string, extra: object = {}) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
  stop_details: null,
  usage: { input_tokens: 10, output_tokens: 5 },
  ...extra,
});
const claudeRefusal = {
  ...claude(''),
  content: [],
  stop_reason: 'refusal',
  stop_details: { type: 'refusal', category: 'bio', explanation: 'Declined.' },
};
const gemini = (text: string) => ({
  candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  modelVersion: 'gemini-4-carbon',
});
const openaiResponse = (text: string) => ({
  id: 'resp_1',
  object: 'response',
  created_at: 1,
  status: 'completed',
  model: 'gpt-6-luna',
  output: [{ type: 'message', id: 'm1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }],
  usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
});
const chatCompletion = (text: string, model: string) => ({
  id: 'c1',
  object: 'chat.completion',
  created: 1,
  model,
  choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
});

const KEYS = {
  anthropic: 'sk-ant-test-AAAA1111',
  google: 'AIza-test-BBBB2222',
  openai: 'sk-proj-test-CCCC3333',
  openrouter: 'sk-or-test-DDDD4444',
};
const connections: Connections = {
  anthropic: { apiKey: KEYS.anthropic },
  google: { apiKey: KEYS.google },
  openai: { apiKey: KEYS.openai },
  openrouter: { apiKey: KEYS.openrouter },
  local: { baseURL: 'http://localhost:11434/v1' },
};
const best = PRESETS.find((p) => p.id === 'best')!;
const Topic = z.object({ title: z.string(), slides: z.array(z.string()) });
const request = { role: 'writer' as const, task: 'test', schema: Topic, system: 'Plan the topic.', content: [{ type: 'text' as const, text: 'Slides 1–3' }] };
const topic = { title: 'Heme synthesis', slides: ['1', '2', '3'] };

afterEach(() => vi.restoreAllMocks());

describe('Presets', () => {
  it('every Preset fills every Role with a catalogued model', () => {
    const roles = ['planner', 'writer', 'verifier', 'transcriber', 'vision', 'coder', 'fast'];
    for (const preset of PRESETS) {
      expect(Object.keys(preset.roles).sort()).toEqual([...roles].sort());
      for (const choice of [...Object.values(preset.roles), ...Object.values(preset.fallbacks)]) {
        expect(familyOf(choice), `${preset.id}: ${choice.model}`).not.toBe('unknown');
      }
    }
  });

  it('pairs the writer and verifier from different families in every built-in Preset', () => {
    for (const preset of PRESETS) expect(familyWarning(preset.roles), preset.id).toBeUndefined();
  });

  it('warns when the writer and verifier share a family', () => {
    const roles: Roles = { ...best.roles, verifier: { provider: 'anthropic', model: 'claude-sonnet-5-5' } };
    expect(familyWarning(roles)).toMatch(/same model family/);
  });

  it('gives a family to model ids it has never seen', () => {
    expect(familyOf({ provider: 'local', model: 'qwen3.7:14b' })).toBe('qwen');
    expect(familyOf({ provider: 'openrouter', model: 'google/gemma-5-9b-it' })).toBe('gemma');
    expect(familyOf({ provider: 'local', model: 'gpt-oss:120b' })).toBe('gpt-oss');
  });
});

describe('gateway', () => {
  it('answers with the Role’s model, its effort and server-side fallback switched on', async () => {
    const { fetch, seen } = fakeFetch(() => ({ json: claude(json(topic)) }));
    const gateway = createGateway({ connections, roles: best.roles, fetch });

    const answer = await gateway.generate(request);

    expect(answer.data).toEqual(topic);
    expect(answer.model).toEqual(best.roles.writer);
    expect(answer.fellBack).toBeUndefined();
    const body = seen[0]!.body as { model: string; fallbacks: string; output_config: { effort: string } };
    expect(body.model).toBe('claude-opus-5-5');
    expect(body.output_config.effort).toBe('high');
    expect(body.fallbacks).toBe('default');
    expect(seen[0]!.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
  });

  it('reports a server-side fallback that answered in the same call', async () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      iterations: [
        { type: 'message', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 0 },
        { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 10, output_tokens: 5 },
      ],
    };
    const { fetch } = fakeFetch(() => ({ json: claude(json(topic), { model: 'claude-opus-5', usage }) }));
    const answer = await createGateway({ connections, roles: best.roles, fetch }).generate(request);

    expect(answer.model).toEqual({ provider: 'anthropic', model: 'claude-opus-5' });
    expect(answer.fellBack).toEqual({ from: best.roles.writer, by: 'provider' });
  });

  it('retries a refused request on the Role’s fallback model and says so', async () => {
    const { fetch, seen } = fakeFetch((req) =>
      req.url.includes('anthropic') ? { json: claudeRefusal } : { json: gemini(json(topic)) },
    );
    const gateway = createGateway({ connections, roles: best.roles, fallbacks: best.fallbacks, fetch });

    const answer = await gateway.generate(request);

    expect(answer.data).toEqual(topic);
    expect(answer.model).toEqual(best.fallbacks.writer);
    expect(answer.fellBack).toEqual({ from: best.roles.writer, by: 'knowsis' });
    expect(seen.map((s) => new URL(s.url).host)).toEqual(['api.anthropic.com', 'generativelanguage.googleapis.com']);
  });

  it('fails with a refused error when the Role has no fallback', async () => {
    const { fetch } = fakeFetch(() => ({ json: claudeRefusal }));
    const gateway = createGateway({ connections, roles: best.roles, fetch });
    await expect(gateway.generate(request)).rejects.toMatchObject({ problem: 'refused' });
  });

  it('asks once more when an answer does not fit the schema, then explains', async () => {
    const replies = [claude('{"title": "Heme"}'), claude(json(topic))];
    const { fetch } = fakeFetch(() => ({ json: replies.shift() ?? claude('not json') }));
    const gateway = createGateway({ connections, roles: best.roles, fetch });
    expect((await gateway.generate(request)).data).toEqual(topic);
    await expect(gateway.generate(request)).rejects.toMatchObject({ problem: 'bad-output' });
  });

  it('asks for a key when the Role’s provider is not connected', async () => {
    const { fetch, seen } = fakeFetch(() => ({ json: claude(json(topic)) }));
    const gateway = createGateway({ connections: {}, roles: best.roles, fetch });
    const error = await gateway.generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ problem: 'missing-key', provider: 'anthropic' });
    expect(seen).toHaveLength(0);
  });
});

describe('web tools', () => {
  const fetched = (url: string, title: string | null, source: object) => [
    { type: 'server_tool_use', id: `srv_${url}`, name: 'web_fetch', input: { url } },
    { type: 'web_fetch_tool_result', tool_use_id: `srv_${url}`, content: { type: 'web_fetch_result', url, retrieved_at: '2026-12-06T00:00:00Z', content: { type: 'document', title, source } } },
  ];
  const text = (data: string) => ({ type: 'text', media_type: 'text/plain', data });
  const browse = { role: 'writer' as const, task: 'test.browse', system: 'Open sources.', content: [{ type: 'text' as const, text: 'Acute limb ischemia' }] };

  it('gives an Anthropic writer search and fetch, and answers only the pages fetch returned text for', async () => {
    const blocks = [
      ...fetched('https://example.org/review', 'ALI review', text('Absent pulse follows arterial occlusion.')),
      ...fetched('https://example.org/review', 'ALI review', text('A repeat fetch.')),
      ...fetched('https://example.org/guideline.pdf', 'Guideline', { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' }),
      { type: 'web_fetch_tool_result', tool_use_id: 'srv_x', content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' } },
      { type: 'text', text: 'See also https://typed-by-the-model.example/page.' },
    ];
    const { fetch, seen } = fakeFetch(() => ({ json: claude('', { content: blocks }) }));
    const answer = await createGateway({ connections, roles: best.roles, fetch }).browse!(browse);

    expect(answer.data).toEqual([{ url: 'https://example.org/review', title: 'ALI review', text: 'Absent pulse follows arterial occlusion.' }]);
    const body = seen[0]!.body as { tools: Array<{ type: string; name: string }> };
    expect(body.tools.map((t) => t.type)).toEqual(['web_search_20250305', 'web_fetch_20250910']);
    expect(seen[0]!.headers['anthropic-beta']).toContain('web-fetch-2025-09-10');
  });

  it('gives a writer from a provider whose tools return no page text nothing to cite, and makes no request', async () => {
    const { fetch, seen } = fakeFetch(() => ({ json: gemini('x') }));
    const roles: Roles = { ...best.roles, writer: { provider: 'google', model: 'gemini-4-carbon' } };
    expect((await createGateway({ connections, roles, fetch }).browse!(browse)).data).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it('replays recorded pages and rejects a recording that is not a page', async () => {
    const page = { url: 'https://example.org/review', title: 'ALI review', text: 'Absent pulse.' };
    const gateway = recordedGateway({ 'test.browse': [[page], [{ url: 'not a url' }]] });
    expect((await gateway.browse(browse)).data).toEqual([page]);
    await expect(gateway.browse(browse)).rejects.toThrow();
    expect(gateway.browsed).toHaveLength(2);
  });

  it('rejects non-http(s) URLs in OpenedPage, browse, and recordedGateway', async () => {
    const badUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.org/doc.txt',
    ];
    for (const url of badUrls) {
      expect(OpenedPage.safeParse({ url, title: 'Bad', text: 'Body' }).success, url).toBe(false);
      await expect(recordedGateway({ 'test.browse': [[{ url, title: 'Bad', text: 'Body' }]] }).browse(browse), url).rejects.toThrow();
    }
    const blocks = [
      ...badUrls.flatMap((url) => fetched(url, 'Bad', text('Body'))),
      ...fetched('https://example.org/ok', 'Valid HTTPS', text('HTTPS body')),
      ...fetched('http://example.org/http-ok', 'Valid HTTP', text('HTTP body')),
    ];
    const { fetch } = fakeFetch(() => ({ json: claude('', { content: blocks }) }));
    const answer = await createGateway({ connections, roles: best.roles, fetch }).browse!(browse);
    expect(answer.data).toEqual([
      { url: 'https://example.org/ok', title: 'Valid HTTPS', text: 'HTTPS body' },
      { url: 'http://example.org/http-ok', title: 'Valid HTTP', text: 'HTTP body' },
    ]);
  });

  it('drops whitespace-only fetched text', async () => {
    expect(OpenedPage.safeParse({ url: 'https://example.org/ws', title: 'Blank', text: '   \n\t  ' }).success).toBe(false);
    await expect(
      recordedGateway({ 'test.browse': [[{ url: 'https://example.org/ws', title: 'Blank', text: '   \n\t  ' }]] }).browse(browse),
    ).rejects.toThrow();

    const blocks = [
      ...fetched('https://example.org/ws', 'Whitespace', text('   \n\t  ')),
      ...fetched('https://example.org/ok', 'Valid', text('  Kept formatting.\n')),
    ];
    const { fetch } = fakeFetch(() => ({ json: claude('', { content: blocks }) }));
    const answer = await createGateway({ connections, roles: best.roles, fetch }).browse!(browse);
    expect(answer.data).toEqual([{ url: 'https://example.org/ok', title: 'Valid', text: '  Kept formatting.\n' }]);
  });

  it('falls back to the URL when fetched title is empty or blank', async () => {
    const blocks = [
      ...fetched('https://example.org/empty-title', '', text('Has text')),
      ...fetched('https://example.org/blank-title', '   ', text('Has text 2')),
      ...fetched('https://example.org/null-title', null, text('Has text 3')),
    ];
    const { fetch } = fakeFetch(() => ({ json: claude('', { content: blocks }) }));
    const answer = await createGateway({ connections, roles: best.roles, fetch }).browse!(browse);
    expect(answer.data).toEqual([
      { url: 'https://example.org/empty-title', title: 'https://example.org/empty-title', text: 'Has text' },
      { url: 'https://example.org/blank-title', title: 'https://example.org/blank-title', text: 'Has text 2' },
      { url: 'https://example.org/null-title', title: 'https://example.org/null-title', text: 'Has text 3' },
    ]);
  });

  it('ignores malformed or nullish tool outputs without throwing', () => {
    const pages = openedPages([
      { type: 'tool-result', toolName: 'web_fetch', output: null },
      { type: 'tool-result', toolName: 'web_fetch', output: undefined },
      { type: 'tool-result', toolName: 'web_fetch', output: { type: 'web_fetch_result' } },
      { type: 'tool-result', toolName: 'web_fetch', output: { type: 'web_fetch_result', content: null } },
      { type: 'tool-result', toolName: 'web_fetch', output: { type: 'web_fetch_result', content: { source: null } } },
      { type: 'tool-result', toolName: 'web_fetch', output: { type: 'web_fetch_result', url: 'https://example.org/ok', content: { title: 42, source: { type: 'text', data: 'Body' } } } },
    ]);
    expect(pages).toEqual([{ url: 'https://example.org/ok', title: 'https://example.org/ok', text: 'Body' }]);
  });
});

describe('PDF input', () => {
  const pdf = {
    type: 'pdf' as const,
    data: new Uint8Array([37, 80, 68, 70]),
    name: 'heme.pdf',
    pages: [
      { page: 1, text: 'Heme metabolism', image: new Uint8Array([1, 2, 3]) },
      { page: 2, text: 'ALA synthase is rate limiting', image: new Uint8Array([4, 5, 6]) },
    ],
  };
  const ask = { ...request, role: 'planner' as const, content: [pdf] };
  const localRoles = (planner: string): Roles => ({ ...best.roles, planner: { provider: 'local', model: planner } });
  const contentOf = (body: unknown) =>
    (body as { messages: Array<{ role: string; content: unknown }> }).messages.find((m) => m.role === 'user')!.content as Array<{ type: string; text?: string }>;

  it('sends the PDF file to a model that reads PDFs', async () => {
    const { fetch, seen } = fakeFetch(() => ({ json: claude(json(topic)) }));
    await createGateway({ connections, roles: best.roles, fetch }).generate(ask);
    const sent = (seen[0]!.body as { messages: Array<{ content: Array<{ type: string }> }> }).messages[0]!.content;
    expect(sent.map((p) => p.type)).toEqual(['document']);
  });

  it('sends page text and page images to a local model that sees images', async () => {
    const { fetch, seen } = fakeFetch(() => ({ json: chatCompletion(json(topic), 'gemma4:12b') }));
    await createGateway({ connections, roles: localRoles('gemma4:12b'), fetch }).generate(ask);
    const parts = contentOf(seen[0]!.body);
    expect(parts.map((p) => p.type)).toEqual(['text', 'image_url', 'text', 'image_url']);
    expect(parts[2]!.text).toContain('ALA synthase is rate limiting');
  });

  it('sends page text only to a local model without vision', async () => {
    const { fetch, seen } = fakeFetch(() => ({ json: chatCompletion(json(topic), 'gpt-oss:20b') }));
    await createGateway({ connections, roles: localRoles('gpt-oss:20b'), fetch }).generate(ask);
    const parts = contentOf(seen[0]!.body);
    expect(parts.map((p) => p.type)).toEqual(['text', 'text']);
  });
});

describe('video input', () => {
  it('sends a YouTube window to Gemini as audio only, and refuses a model that cannot watch video', async () => {
    const { fetch, seen } = fakeFetch(() => ({ json: gemini(json(topic)) }));
    const roles: Roles = { ...best.roles, transcriber: { provider: 'google', model: 'gemini-4-hydrogen' } };
    const ask = { ...request, role: 'transcriber' as const, content: [{ type: 'video' as const, url: 'https://www.youtube.com/watch?v=QYNaUkXtS-E', start: 900, end: 1800, audioOnly: true }] };
    await createGateway({ connections, roles, fetch }).generate(ask);
    const part = (seen[0]!.body as { contents: Array<{ parts: Array<Record<string, unknown>> }> }).contents[0]!.parts[0]!;
    expect(part).toMatchObject({
      fileData: { fileUri: 'https://www.youtube.com/watch?v=QYNaUkXtS-E' },
      videoMetadata: { startOffset: '900s', endOffset: '1800s', contentLayers: ['AUDIO'] },
    });
    const claude = createGateway({ connections, roles: { ...roles, transcriber: best.roles.writer }, fetch });
    await expect(claude.generate(ask)).rejects.toThrow(/cannot watch YouTube videos/);
  });
});

describe('connection test', () => {
  it('reports which model answered', async () => {
    const { fetch } = fakeFetch(() => ({ json: claude('OK', { model: 'claude-haiku-5-5' }) }));
    const result = await testConnection('anthropic', connections, { fetch });
    expect(result).toMatchObject({ ok: true, model: 'claude-haiku-5-5' });
  });

  it('lists local models and answers with the preferred one', async () => {
    const { fetch } = fakeFetch((req) =>
      req.url.endsWith('/models')
        ? { json: { data: [{ id: 'gemma4:12b' }, { id: 'gpt-oss:20b' }] } }
        : { json: chatCompletion('OK', 'gpt-oss:20b') },
    );
    const result = await testConnection('local', connections, { fetch, prefer: 'gpt-oss:20b' });
    expect(result).toMatchObject({ ok: true, model: 'gpt-oss:20b', models: ['gemma4:12b', 'gpt-oss:20b'] });
  });

  it.each([
    ['anthropic', 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'bad-key'],
    ['anthropic', 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, 'no-credit'],
    ['google', 400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }, 'bad-key'],
    ['openai', 429, { error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' } }, 'no-credit'],
    ['openai', 429, { error: { message: 'Rate limit reached for requests.', type: 'requests', code: 'rate_limit_exceeded' } }, 'rate-limit'],
    ['openrouter', 402, { error: { code: 402, message: 'Insufficient credits' } }, 'no-credit'],
    ['anthropic', 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'provider-down'],
  ] as const)('explains %s HTTP %i in plain language (%s)', async (provider, status, body, problem) => {
    const { fetch } = fakeFetch(() => ({ status, json: body }));
    const result = await testConnection(provider, connections, { fetch });
    expect(result).toMatchObject({ ok: false, problem });
  });

  it('says the local server is not running when nothing answers', async () => {
    const { fetch } = fakeFetch(() => 'network-error');
    const result = await testConnection('local', connections, { fetch });
    expect(result).toMatchObject({ ok: false, problem: 'not-running' });
  });

  it('says a running local server has no models', async () => {
    const { fetch } = fakeFetch(() => ({ json: { data: [] } }));
    const result = await testConnection('local', connections, { fetch });
    expect(result).toMatchObject({ ok: false, problem: 'no-model' });
  });
});

describe('keys', () => {
  it('sends each key only to its own provider, in a header, and never prints it', async () => {
    const printed: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(args.map(String).join(' ')));
    }
    const { fetch, seen } = fakeFetch((req) => {
      const host = new URL(req.url).host;
      if (host === 'api.anthropic.com') return { status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
      if (host === 'generativelanguage.googleapis.com') return { json: gemini('OK') };
      if (host === 'api.openai.com') return { json: openaiResponse('OK') };
      if (req.url.endsWith('/models')) return { json: { data: [{ id: 'gpt-oss:20b' }] } };
      return { json: chatCompletion('OK', 'gpt-oss:20b') };
    });

    const results = [];
    for (const provider of ['anthropic', 'google', 'openai', 'openrouter', 'local'] as const) {
      results.push(await testConnection(provider, connections, { fetch }));
    }
    await createGateway({ connections, roles: best.roles, fetch }).generate(request).catch(() => undefined);

    const home = { anthropic: 'api.anthropic.com', google: 'generativelanguage.googleapis.com', openai: 'api.openai.com', openrouter: 'openrouter.ai' };
    for (const [provider, key] of Object.entries(KEYS)) {
      for (const s of seen) {
        expect(s.url).not.toContain(key);
        expect(JSON.stringify(s.body ?? '')).not.toContain(key);
        const carriesKey = Object.values(s.headers).some((value) => value.includes(key));
        expect(carriesKey, `${provider} key sent to ${s.url}`).toBe(new URL(s.url).host === home[provider as keyof typeof home]);
      }
      expect(printed.join('\n')).not.toContain(key);
      expect(JSON.stringify(results)).not.toContain(key);
    }
    expect(seen.length).toBeGreaterThanOrEqual(6);
  });
});

describe('recorded gateway', () => {
  it('replays recorded replies in order and records each request', async () => {
    const gateway = recordedGateway({ test: [topic, { title: 'Porphyrias', slides: ['4'] }] });
    expect((await gateway.generate(request)).data).toEqual(topic);
    expect((await gateway.generate(request)).data.title).toBe('Porphyrias');
    expect(gateway.calls).toHaveLength(2);
    await expect(gateway.generate(request)).rejects.toThrow(/No recorded reply/);
  });

  it('rejects a recording that no longer matches the schema', async () => {
    const gateway = recordedGateway({ test: [{ title: 'Heme' }] });
    await expect(gateway.generate(request)).rejects.toThrow();
  });
});
