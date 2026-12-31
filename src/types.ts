import { z } from 'zod';

const assertion = z.string().min(1);

const rubricSchema = z.strictObject({
  /** The reply must be a JSON object or array. Implied by `schema` and by `expected`. */
  json: z.boolean().optional(),
  /** JSON Schema the reply must satisfy. It is converted to Zod before use. */
  schema: z.record(z.string(), z.unknown()).optional(),
  /** Plain text (case is ignored), or a regular expression written as /pattern/flags. */
  must_include: z.array(assertion).default([]),
  must_exclude: z.array(assertion).default([]),
  max_ms: z.number().positive().optional(),
});

const caseSchema = z.strictObject({
  id: z.string().min(1),
  /** Text fills {{input}}. An object fills one placeholder per key. */
  input: z.union([z.string(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))]),
  /** Fields the JSON reply must contain. Extra fields in the reply are allowed. */
  expected: z.record(z.string(), z.unknown()).optional(),
  rubric: rubricSchema.prefault({}),
  /** Reply replayed when the model is "mock". */
  mock: z.strictObject({ reply: z.string(), ms: z.number().nonnegative().default(0) }).optional(),
});

export const datasetSchema = z
  .strictObject({ name: z.string().min(1), cases: z.array(caseSchema).min(1) })
  .refine((d) => new Set(d.cases.map((c) => c.id)).size === d.cases.length, 'Every case needs a unique id');

export type Dataset = z.infer<typeof datasetSchema>;
export type GoldenCase = Dataset['cases'][number];

export interface Reply {
  text: string;
  ms: number;
}

export type Adapter = (prompt: string, golden: GoldenCase) => Promise<Reply>;

export interface CaseResult {
  id: string;
  passed: boolean;
  failures: string[];
  reply: string;
  ms: number;
}

export interface EvalReport {
  name: string;
  model: string;
  threshold: number;
  total: number;
  failed: number;
  passRate: number;
  passed: boolean;
  avgMs: number;
  results: CaseResult[];
}
