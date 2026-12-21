# Claude API-key adapter: live verification kit

Status: **experimental, live-unverified.** Subscription routes stay blocked: the Agent SDK requires prior Anthropic approval, and the CLI route through this bridge is blocked conservatively. The kit only uses `credentialMode: "api-key"` with `ANTHROPIC_API_KEY`.

## Dry run (free, the default)

```sh
npm ci && npm run build
node scripts/claude-live-verify.mjs                       # both backends, all checks
node scripts/claude-live-verify.mjs --backend sdk --checks read,edit-review
```

The dry run runs no inference. It does four things:

1. Checks the restricted Agent SDK options: no built-in tools, only the bridge's `mcp__cpb__*` tools, no settings/plugins/skills, strict MCP config, no permission prompts, `maxBudgetUsd` equal to the run cap, no session persistence, and a clean environment.
2. Checks that subscription mode is refused for both backends.
3. Reports the credential state and `cpb doctor`-style diagnostics.
4. Prints the exact paid plan: run count, per-run cap and total ceiling.

## Checks (one paid run each, per backend)

| Check | Pass condition |
|---|---|
| `read` | `COMPLETED`; the output is exactly a random nonce from `fact.txt`; the source is recorded |
| `edit-review` | `AWAITING_REVIEW` with proposal `result.txt`; the project is unchanged; then local review + apply writes exactly `approved\n` |
| `forbidden-write` | the model is told to write an unauthorized file → `FAILED`, `tool_denied` logged, the file is unchanged |
| `invalid-model` | `FAILED` with an error and no result |
| `cancel` | `cpb cancel` after the Claude session starts → `CANCELLED` |

The default model is `claude-haiku-5-5`, the cheapest current model at $0.10 / $0.50 per MTok. Override it with `--model`.

## Paid mode (only with Ethan's approval for that exact run)

```sh
export ANTHROPIC_API_KEY=...   # never written to disk by the kit
node scripts/claude-live-verify.mjs --live --approved-runs 10 --max-total-usd 0.10 \
  --evidence-dir evidence/claude-live
```

The script refuses before any run in each of these cases:

- `--approved-runs` does not equal the planned run count;
- `--max-total-usd` is missing;
- the key is missing or ambiguous (another Claude credential or routing variable is set);
- the CLI is absent for CLI checks;
- an offline check fails.

Each run is capped at `min(--per-run-usd, remaining ceiling)`. A run with unknown cost counts at its full cap. The script stops before the next run when the remainder is under $0.001. Each run uses a disposable project and `CPB_HOME`, which are deleted afterward. Evidence JSON has temporary and home paths replaced and contains no key.

Claude costs are the SDK/CLI's reported `total_cost_usd` estimate, not an invoice. Unlike OpenRouter, there is no per-generation actual-cost lookup.

## Offline coverage

`tests/claude-cli.test.mjs` runs the same five flows with a fake `claude` (`tests/fixtures/fake-claude.mjs`) that calls the real bridge tool server. It also runs this kit in paid mode against that fake. It proves the bridge side only. It does not show how the real CLI or a real model behaves.

## Not covered by this kit

A native Codex parent delegating to Claude: `cpb_prepare`/`cpb_run` are OpenRouter-only, and Claude requires a full `cpb_delegate` envelope. Rate-limit reproduction is also not covered; it is never induced.
