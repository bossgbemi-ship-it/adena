import { afterEach, describe, expect, it, vi } from 'vitest';
import { toEmail, toMarkdown, upsertComment } from './reporter';
import { FatalError, liveAdapter, loadDataset, mockAdapter, renderPrompt, runEval } from './runner';
import { checkRubrics, diff, scoreCase } from './scorer';
import { datasetSchema, type GoldenCase } from './types';

const golden = (patch: Record<string, unknown>): GoldenCase =>
  datasetSchema.parse({ name: 't', cases: [{ id: 'a', input: 'hi', ...patch }] }).cases[0]!;
const score = (patch: Record<string, unknown>, text: string, ms = 10) => scoreCase(golden(patch), { text, ms }).failures;

afterEach(() => vi.unstubAllGlobals());

describe('scoreCase', () => {
  it('accepts fenced JSON and rejects prose', () => {
    expect(score({ rubric: { json: true } }, '```json\n{"a":1}\n```')).toEqual([]);
    expect(score({ rubric: { json: true } }, 'Sure! {"a":1}')[0]).toContain('not valid JSON');
  });
  it('checks the schema', () => {
    const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] };
    expect(score({ rubric: { schema } }, '{"n":1}')).toEqual([]);
    expect(score({ rubric: { schema } }, '{"n":"1"}')[0]).toMatch(/^Schema: n:/);
  });
  it('checks text, patterns and latency', () => {
    expect(score({ rubric: { must_include: ['HELLO', '/^h/'] } }, 'hello')).toEqual([]);
    expect(score({ rubric: { must_exclude: ['/hel+o/i'] } }, 'Hello')).toHaveLength(1);
    expect(score({ rubric: { max_ms: 100 } }, 'x', 101)).toEqual(['Too slow: 101 ms, limit 100 ms']);
  });
  it('reports each expected field that differs and allows extra ones', () => {
    expect(diff({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [1, 3] }, z: 0 })).toEqual(['b.c[1]: expected 2, got 3']);
    expect(diff({ a: null }, {})).toEqual(['a: expected null, got nothing']);
  });
  it('refuses a broken pattern before the run', () => {
    expect(() => checkRubrics([golden({ rubric: { must_include: ['/(/'] } })])).toThrow('Case "a"');
  });
});

it('fills placeholders and names a missing one', () => {
  expect(renderPrompt('Say {{ input }} for $& money', golden({ input: 'a $& b' }))).toBe('Say a $& b for $& money');
  expect(() => renderPrompt('{{other}}', golden({}))).toThrow('{{other}}');
});

describe('runEval', () => {
  const base = async (threshold: number) =>
    runEval({ dataset: await loadDataset('examples/golden.json'), template: '{{message}}', model: 'mock', threshold, adapter: mockAdapter });

  it('passes exactly at the threshold and blocks above it', async () => {
    expect(await base(0.75)).toMatchObject({ passRate: 0.75, failed: 1, passed: true });
    expect((await base(0.76)).passed).toBe(false);
  });
  it('never runs more than four requests at once and keeps the order', async () => {
    let active = 0;
    let peak = 0;
    const dataset = datasetSchema.parse({ name: 't', cases: Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, input: 'x' })) });
    const report = await runEval({ dataset, template: '', model: 'm', threshold: 1, adapter: async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 3));
      active--;
      return { text: 'ok', ms: 1 };
    } });
    expect(peak).toBe(4);
    expect(report.results.map((r) => r.id)).toEqual(dataset.cases.map((c) => c.id));
  });
});

describe('liveAdapter', () => {
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it.each([
    ['gpt-6-luna', 'api.openai.com', { choices: [{ message: { content: 'hi' } }] }],
    ['claude-haiku-5-5', 'api.anthropic.com', { content: [{ type: 'text', text: 'hi' }] }],
    ['gemini-3.8-flash', 'generativelanguage.googleapis.com', { candidates: [{ content: { parts: [{ text: 'hi' }] } }] }],
  ])('sends %s to %s', async (model, host, body) => {
    const fetch = vi.fn(async (_url: string) => reply(200, body));
    vi.stubGlobal('fetch', fetch);
    expect((await liveAdapter(model, 'k')('p', golden({}))).text).toBe('hi');
    expect(new URL(fetch.mock.calls[0]![0]).host).toBe(host);
  });
  it('retries when rate limited but stops at once on a bad key', async () => {
    const busy = vi.fn().mockResolvedValueOnce(reply(429, {})).mockResolvedValueOnce(reply(200, { choices: [{ message: { content: 'ok' } }] }));
    vi.stubGlobal('fetch', busy);
    expect((await liveAdapter('gpt-6-luna', 'k', 1)('p', golden({}))).text).toBe('ok');
    const denied = vi.fn(async () => reply(401, { error: { message: 'bad key' } }));
    vi.stubGlobal('fetch', denied);
    await expect(liveAdapter('gpt-6-luna', 'k', 1)('p', golden({}))).rejects.toBeInstanceOf(FatalError);
    expect(denied).toHaveBeenCalledTimes(1);
  });
});

describe('reports', () => {
  const report = {
    name: 'T<b>', model: 'm', threshold: 0.85, total: 1, failed: 1, passRate: 0, passed: false, avgMs: 1,
    results: [{ id: '@everyone', passed: false, failures: ['Missing <x>'], reply: '```\n</details> @someone', ms: 1 }],
  };
  it('keeps model output inside a fence it cannot close', () => {
    const markdown = toMarkdown(report);
    expect(markdown).toContain('````\n```\n</details> @someone\n````');
    expect(markdown).not.toContain('@everyone');
  });
  it('escapes HTML in the email', () => {
    const { html, subject } = toEmail(report);
    expect(html).toContain('Missing &lt;x&gt;');
    expect(html).not.toContain('T<b>');
    expect(subject).toMatch(/^Blocked/);
  });
  it('edits its own comment and leaves copies by people alone', async () => {
    const createComment = vi.fn();
    const updateComment = vi.fn();
    const marker = '<!-- adena:golden.json -->';
    const octokit = (comments: unknown[]) => ({ paginate: async () => comments, rest: { issues: { listComments: {}, createComment, updateComment } } }) as never;
    const target = { owner: 'o', repo: 'r', issue_number: 1 };
    await upsertComment(octokit([{ id: 7, user: { type: 'User' }, body: marker }]), target, 'golden.json', 'x');
    expect(createComment).toHaveBeenCalledOnce();
    await upsertComment(octokit([{ id: 9, user: { type: 'Bot' }, body: marker }]), target, 'golden.json', 'x');
    expect(updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 9 }));
  });
});
