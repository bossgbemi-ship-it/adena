import type { getOctokit } from '@actions/github';
import { Resend } from 'resend';
import type { EvalReport } from './types';

const MAX_REPLY = 1500;
const MAX_COMMENT = 60_000;

// Floor, so 84.96% never shows as the 85% it needed.
const percent = (n: number) => `${Math.floor(n * 1000 + 1e-9) / 10}%`;
const clip = (text: string) => (text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY)}\n(cut short)` : text);
const html = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Fences text the model wrote, with a fence longer than any inside it, so it cannot add links or mentions. */
function fence(text: string, language = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${language}\n${text}\n${ticks}`;
}

const summaryLine = (r: EvalReport) =>
  r.passed
    ? `Passed: ${percent(r.passRate)} of cases, ${percent(r.threshold)} needed`
    : `Blocked: ${percent(r.passRate)} of cases passed, ${percent(r.threshold)} needed`;

export function toMarkdown(report: EvalReport): string {
  const failures = report.results.filter((r) => !r.passed);
  let body = [
    `### ${summaryLine(report)}`,
    '',
    '| Pass rate | Average latency | Failed cases | Model |',
    '| ---: | ---: | ---: | :--- |',
    `| ${percent(report.passRate)} | ${report.avgMs} ms | ${report.failed} of ${report.total} | \`${report.model.replace(/[`|\n]/g, '')}\` |`,
    '',
  ].join('\n');

  let shown = 0;
  let details = '';
  for (const r of failures) {
    const entry = [
      '',
      `**${r.id.replace(/[\\`*_{}[\]<>()#|@!~\n]/g, (c) => (c === '\n' ? ' ' : `&#${c.charCodeAt(0)};`))}**`,
      '',
      fence(r.failures.map((f) => `- ${f.replaceAll('\n', ' ')}`).join('\n'), 'diff'),
      '',
      r.reply ? fence(clip(r.reply)) : '',
      '',
    ].join('\n');
    if (body.length + details.length + entry.length > MAX_COMMENT) break;
    details += entry;
    shown++;
  }
  if (failures.length > 0) {
    const rest = failures.length - shown;
    body += `\n<details>\n<summary>What failed</summary>\n${details}${rest > 0 ? `\nAnother ${rest} failed. See the workflow log.\n` : ''}\n</details>\n`;
  }
  return body;
}

export function toEmail(report: EvalReport, link?: string): { subject: string; html: string } {
  const cell = 'padding:10px 0;border-bottom:1px solid #e4e4e7;';
  const row = (label: string, value: string) =>
    `<tr><td style="${cell}color:#52525b">${label}</td><td align="right" style="${cell}font-family:ui-monospace,Menlo,Consolas,monospace">${html(value)}</td></tr>`;
  const failures = report.results
    .filter((r) => !r.passed)
    .slice(0, 20)
    .map((r) => `<p style="margin:16px 0 4px;font-weight:600">${html(r.id)}</p>${r.failures.map((f) => `<p style="margin:0;color:#52525b">${html(f.slice(0, 300))}</p>`).join('')}`)
    .join('');
  return {
    subject: `${report.passed ? 'Passed' : 'Blocked'}: ${report.name} (${percent(report.passRate)})`,
    html: `<!doctype html><html lang="en"><body style="margin:0;background:#ffffff;color:#18181b;font:15px/1.5 -apple-system,'Segoe UI',Helvetica,Arial,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:32px 20px">
<h1 style="margin:0 0 4px;font-size:20px">${html(summaryLine(report))}</h1>
<p style="margin:0 0 20px;color:#52525b">${html(report.name)}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-top:2px solid #18181b">
${row('Pass rate', percent(report.passRate))}${row('Average latency', `${report.avgMs} ms`)}${row('Failed cases', `${report.failed} of ${report.total}`)}${row('Model', report.model)}
</table>${failures}
${link ? `<p style="margin:24px 0 0"><a href="${html(link)}" style="color:#18181b">Open the workflow run</a></p>` : ''}
</div></body></html>`,
  };
}

/** Updates this gate's own comment if there is one, so a busy pull request gets one comment and not twenty. */
export async function upsertComment(
  octokit: ReturnType<typeof getOctokit>,
  target: { owner: string; repo: string; issue_number: number },
  key: string,
  markdown: string,
): Promise<void> {
  const marker = `<!-- adena:${key.replace(/[^\w./-]/g, '_').replaceAll('--', '__')} -->`;
  const body = `${marker}\n${markdown}`;
  const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...target, per_page: 100 });
  const existing = comments.find((c) => c.user?.type === 'Bot' && c.body?.startsWith(marker));
  if (existing) {
    await octokit.rest.issues.updateComment({ owner: target.owner, repo: target.repo, comment_id: existing.id, body });
  } else {
    await octokit.rest.issues.createComment({ ...target, body });
  }
}

export async function sendDigest(apiKey: string, from: string, to: string, report: EvalReport, link?: string): Promise<void> {
  const { error } = await new Resend(apiKey).emails.send({ from, to, ...toEmail(report, link) });
  if (error) throw new Error(error.message);
}
