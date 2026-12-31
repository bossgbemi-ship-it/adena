import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { checkRubrics, scoreCase } from './scorer';
import { type Adapter, type CaseResult, type Dataset, datasetSchema, type EvalReport, type GoldenCase } from './types';

const CONCURRENCY = 4;
const ATTEMPTS = 3;
const TIMEOUT_MS = 60_000;

/** A problem that would fail every case the same way, such as a rejected key. */
export class FatalError extends Error {}

export async function loadDataset(path: string): Promise<Dataset> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read the dataset at ${path}. ${(error as Error).message}`);
  }
  const result = datasetSchema.safeParse(json);
  if (!result.success) throw new Error(`The dataset at ${path} is not valid.\n${z.prettifyError(result.error)}`);
  checkRubrics(result.data.cases);
  return result.data;
}

export function renderPrompt(template: string, golden: GoldenCase): string {
  const values: Record<string, unknown> = typeof golden.input === 'string' ? { input: golden.input } : golden.input;
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`Case "${golden.id}" has no input for {{${key}}}.`);
    return String(values[key]);
  });
}

interface ProviderReply {
  choices?: { message?: { content?: string | null } }[];
  content?: { text?: string }[];
  candidates?: { content?: { parts?: { text?: string }[] } }[];
  error?: { message?: string };
}

function buildRequest(model: string, key: string, prompt: string): { url: string; headers: Record<string, string>; body: unknown } {
  const messages = [{ role: 'user', content: prompt }];
  if (model.startsWith('claude-')) {
    return {
      url: 'https://api.anthropic.com/v1/messages',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: { model, max_tokens: 4096, messages },
    };
  }
  if (model.startsWith('gemini-')) {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { 'x-goog-api-key': key },
      body: { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
    };
  }
  return {
    url: 'https://api.openai.com/v1/chat/completions',
    headers: { Authorization: `Bearer ${key}` },
    body: { model, messages },
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function liveAdapter(model: string, key: string, backoffMs = 1000): Adapter {
  return async (prompt) => {
    const { url, headers, body } = buildRequest(model, key, prompt);
    let problem = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      if (attempt > 1) await wait(backoffMs * 2 ** (attempt - 2));
      const started = performance.now();
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const data = (await response.json().catch(() => ({}))) as ProviderReply;
        if (response.ok) {
          const text =
            data.choices?.[0]?.message?.content ??
            data.content?.map((part) => part.text ?? '').join('') ??
            data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ??
            '';
          // Retries and waiting do not count against the latency budget.
          return { text, ms: Math.round(performance.now() - started) };
        }
        problem = data.error?.message ?? `HTTP ${response.status}`;
        if ([400, 401, 403, 404].includes(response.status)) {
          throw new FatalError(`The provider refused the request (HTTP ${response.status}). ${problem}`);
        }
      } catch (error) {
        if (error instanceof FatalError) throw error;
        problem = (error as Error).message;
      }
    }
    throw new Error(`No reply after ${ATTEMPTS} attempts. ${problem}`);
  };
}

export const mockAdapter: Adapter = async (_prompt, golden) => {
  if (!golden.mock) throw new Error('This case has no mock reply.');
  return { text: golden.mock.reply, ms: golden.mock.ms };
};

export async function runEval(options: {
  dataset: Dataset;
  template: string;
  model: string;
  threshold: number;
  adapter: Adapter;
}): Promise<EvalReport> {
  const { dataset, template, model, threshold, adapter } = options;
  // Render everything first, so a missing placeholder stops the run before any request.
  const jobs = dataset.cases.map((golden) => ({ golden, prompt: renderPrompt(template, golden) }));
  const results: CaseResult[] = new Array(jobs.length);

  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (next < jobs.length && !stopped) {
      const i = next++;
      const { golden, prompt } = jobs[i]!;
      try {
        results[i] = scoreCase(golden, await adapter(prompt, golden));
      } catch (error) {
        if (error instanceof FatalError) {
          stopped = true;
          throw error;
        }
        results[i] = { id: golden.id, passed: false, failures: [(error as Error).message], reply: '', ms: 0 };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));

  const answered = results.filter((r) => r.reply !== '');
  const failed = results.filter((r) => !r.passed).length;
  const passRate = (results.length - failed) / results.length;
  return {
    name: dataset.name,
    model,
    threshold,
    total: results.length,
    failed,
    passRate,
    passed: passRate >= threshold,
    avgMs: answered.length ? Math.round(answered.reduce((sum, r) => sum + r.ms, 0) / answered.length) : 0,
    results,
  };
}
