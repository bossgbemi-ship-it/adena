import { z } from 'zod';
import type { CaseResult, GoldenCase, Reply } from './types';

/** Takes a whole-reply code fence off, because many models add one to valid JSON. */
export function parseReply(text: string): unknown {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/i.exec(text);
  return JSON.parse(fenced?.[1] ?? text);
}

function toMatcher(assertion: string): (text: string) => boolean {
  const regex = /^\/(.+)\/([a-z]*)$/s.exec(assertion);
  if (regex) {
    // g and y make test() remember its position between calls, so they are dropped.
    const pattern = new RegExp(regex[1]!, regex[2]!.replace(/[gy]/g, ''));
    return (text) => pattern.test(text);
  }
  const needle = assertion.toLowerCase();
  return (text) => text.toLowerCase().includes(needle);
}

/** Lists every place where the expected fields and the reply disagree. */
export function diff(expected: unknown, actual: unknown, path = ''): string[] {
  const at = path || '(root)';
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${at}: expected a list, got ${JSON.stringify(actual)}`];
    const size = expected.length === actual.length ? [] : [`${at}: expected ${expected.length} items, got ${actual.length}`];
    return [...size, ...expected.slice(0, actual.length).flatMap((item, i) => diff(item, actual[i], `${path}[${i}]`))];
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      return [`${at}: expected an object, got ${JSON.stringify(actual)}`];
    }
    return Object.entries(expected).flatMap(([key, value]) =>
      diff(value, (actual as Record<string, unknown>)[key], path ? `${path}.${key}` : key),
    );
  }
  return Object.is(expected, actual) ? [] : [`${at}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual) ?? 'nothing'}`];
}

/** Every check is deterministic: the same reply always gets the same score. */
export function scoreCase(golden: GoldenCase, reply: Reply): CaseResult {
  const { rubric, expected } = golden;
  const failures: string[] = [];

  if (rubric.json || rubric.schema || expected) {
    try {
      const value = parseReply(reply.text);
      if (value === null || typeof value !== 'object') throw new Error('not an object or list');
      if (rubric.schema) {
        const result = z.fromJSONSchema(rubric.schema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(value);
        if (!result.success) {
          failures.push(...result.error.issues.map((i) => `Schema: ${i.path.join('.') || '(root)'}: ${i.message}`));
        }
      }
      if (expected) failures.push(...diff(expected, value).map((d) => `Field ${d}`));
    } catch (error) {
      failures.push(`Reply is not valid JSON: ${(error as Error).message}`);
    }
  }

  for (const assertion of rubric.must_include) {
    if (!toMatcher(assertion)(reply.text)) failures.push(`Missing required text: ${assertion}`);
  }
  for (const assertion of rubric.must_exclude) {
    if (toMatcher(assertion)(reply.text)) failures.push(`Contains banned text: ${assertion}`);
  }
  if (rubric.max_ms !== undefined && reply.ms > rubric.max_ms) {
    failures.push(`Too slow: ${reply.ms} ms, limit ${rubric.max_ms} ms`);
  }

  return { id: golden.id, passed: failures.length === 0, failures, reply: reply.text, ms: reply.ms };
}

/** Fails before any money is spent if a pattern or schema in the dataset cannot be used. */
export function checkRubrics(cases: GoldenCase[]): void {
  for (const { id, rubric } of cases) {
    try {
      for (const assertion of [...rubric.must_include, ...rubric.must_exclude]) toMatcher(assertion);
      if (rubric.schema) z.fromJSONSchema(rubric.schema as Parameters<typeof z.fromJSONSchema>[0]);
    } catch (error) {
      throw new Error(`Case "${id}" has a rubric that cannot be used. ${(error as Error).message}`);
    }
  }
}
