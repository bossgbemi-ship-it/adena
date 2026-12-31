/** Dry run: the whole pipeline on mock replies. No key, no network, no cost. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { toEmail, toMarkdown } from './reporter';
import { loadDataset, mockAdapter, runEval } from './runner';

const [datasetPath = 'examples/golden.json', promptPath = 'examples/prompt.txt', threshold = '0.75'] = process.argv.slice(2);

const report = await runEval({
  dataset: await loadDataset(datasetPath),
  template: await readFile(promptPath, 'utf8'),
  model: 'mock',
  threshold: Number(threshold),
  adapter: mockAdapter,
});
const markdown = toMarkdown(report);
await mkdir('out', { recursive: true });
await writeFile('out/comment.md', markdown);
await writeFile('out/email.html', toEmail(report).html);
console.log(markdown);
console.log('Saved out/comment.md and out/email.html');
if (!report.passed) process.exitCode = 1;
