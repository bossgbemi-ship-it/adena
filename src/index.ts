import { readFile } from 'node:fs/promises';
import * as core from '@actions/core';
import { context, getOctokit } from '@actions/github';
import { sendDigest, toMarkdown, upsertComment } from './reporter';
import { liveAdapter, loadDataset, mockAdapter, runEval } from './runner';

async function main(): Promise<void> {
  const datasetPath = core.getInput('dataset_path', { required: true });
  const promptPath = core.getInput('prompt_path', { required: true });
  const apiKey = core.getInput('api_key', { required: true });
  const model = core.getInput('model') || 'gpt-6-luna';
  const resendKey = core.getInput('resend_api_key');
  const email = core.getInput('notify_email');
  const token = core.getInput('github_token');
  const rawThreshold = core.getInput('pass_threshold') || '0.85';
  const threshold = Number(rawThreshold);
  for (const secret of [apiKey, resendKey]) if (secret) core.setSecret(secret);
  if (!(threshold >= 0 && threshold <= 1)) {
    throw new Error(`pass_threshold must be between 0 and 1, but it is "${rawThreshold}".`);
  }

  const report = await runEval({
    dataset: await loadDataset(datasetPath),
    template: await readFile(promptPath, 'utf8'),
    model,
    threshold,
    adapter: model === 'mock' ? mockAdapter : liveAdapter(model, apiKey),
  });

  core.setOutput('pass_rate', report.passRate);
  core.setOutput('failed_cases', report.failed);
  for (const r of report.results) {
    core.info(`${r.passed ? 'pass' : 'FAIL'}  ${r.id}  ${r.ms} ms`);
    for (const failure of r.failures) core.info(`      ${failure}`);
  }

  const markdown = toMarkdown(report);
  // Reporting problems are warnings. Only the pass rate decides the gate.
  const attempt = async (what: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      core.warning(`Could not ${what}. ${(error as Error).message}`);
    }
  };
  await attempt('write the job summary', () => core.summary.addRaw(markdown, true).write());
  const pull = context.payload.pull_request?.number;
  if (pull && token) {
    await attempt('comment on the pull request (it needs "pull-requests: write", which forks do not get)', () =>
      upsertComment(getOctokit(token), { ...context.repo, issue_number: pull }, datasetPath, markdown),
    );
  }
  if (resendKey && email) {
    const link = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
    await attempt('send the email summary', () => sendDigest(resendKey, core.getInput('notify_from'), email, report, link));
  }

  if (!report.passed) {
    core.setFailed(`${report.failed} of ${report.total} cases failed. The pass rate is ${report.passRate.toFixed(3)} and needs to be at least ${threshold}.`);
  }
}

main().catch((error: unknown) => core.setFailed((error as Error).message));
