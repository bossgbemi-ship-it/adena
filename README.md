# Adena

A GitHub Action that tests your prompt on every pull request and blocks the merge when it gets worse.

**[See it block a real pull request](https://github.com/bossgbemi-ship-it/adena/pull/1)** (open the comment and the failed check)

## How it works

```mermaid
flowchart LR
  PR[Pull request] --> L[Load prompt and<br/>golden dataset]
  L --> R[Run cases,<br/>four at a time]
  R <--> M{{OpenAI, Anthropic,<br/>Gemini or mock}}
  R --> S[Score each reply]
  S --> G{Pass rate meets<br/>the threshold?}
  G -- yes --> OK[Check passes]
  G -- no --> X[Check fails]
  S --> C[One PR comment,<br/>updated in place]
  S -.-> E[Email through Resend]
```

## Use it

Copy [`examples/workflow.yml`](examples/workflow.yml) into your repository and add your provider key as a secret. To block merging, mark the check as required in your branch rules.

| Input | Default | |
| :--- | :--- | :--- |
| `dataset_path` | required | Golden dataset, see [`examples/golden.json`](examples/golden.json) |
| `prompt_path` | required | Prompt template with `{{placeholders}}` |
| `api_key` | required | Provider key, from GitHub Secrets |
| `pass_threshold` | `0.85` | Lowest pass rate that still passes |
| `model` | `gpt-6-luna` | `claude-*` uses Anthropic, `gemini-*` uses Google, `mock` is free |
| `resend_api_key`, `notify_email` | off | Set both to get an email summary |
| `notify_from` | Resend's test sender | An address on your verified Resend domain |
| `github_token` | the workflow's own | Posts the comment |

Outputs: `pass_rate` and `failed_cases`.

Each case can check for `expected` fields, a JSON `schema`, `must_include` and `must_exclude` (text or `/regex/`), and a `max_ms` latency limit.

## Engineering highlights

- **No model grades another model.** Every check is deterministic, so the same reply always gets the same score and a red check can be explained.
- **It fails before it spends.** The dataset, patterns, schemas and placeholders are all validated before the first request. A rejected key stops the run at once.
- **Provider trouble is handled.** Rate limits and timeouts are retried with increasing waits, and that waiting does not count against the latency limit.
- **Reporting cannot break the gate.** A failed comment or email is a warning. Only the pass rate decides the result.
- **Model output is untrusted.** Replies are fenced in the comment and escaped in the email, so they cannot tag people or add links.
- **It tests itself.** CI runs the bundled action on mock replies and checks that it passes at 0.75 and blocks at 0.85.

## Run it locally

```bash
git clone https://github.com/bossgbemi-ship-it/adena.git && cd adena
npm install
npm run test:local
```

This runs scoring and reporting on mock replies and saves the comment and email to `out/`. After changing the source, run `npm run build` and commit `dist/`, because GitHub runs that file directly.

Made by Joseph ♥
