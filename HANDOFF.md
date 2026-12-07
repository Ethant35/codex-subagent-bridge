# Handoff: current state

Author: Ethan. Updated 2026-12-06.

## Released

Latest release: [v1.3.2](https://github.com/Ethant35/codex-subagent-bridge/releases/tag/v1.3.2). Its records are `RELEASE_ARTIFACT.json`, `PUBLICATION_VERIFICATION.json` and `evidence/production-1.3.2`. Cut a new release only when Ethan asks.

## Unreleased on main (PRs #16–#22)

1. **Parent tool reliability (#16).** `cpb_run` takes the `cpb_prepare` arguments plus `maxSpendUsd` and `userApprovedSpend: true`. Every tool declares an `outputSchema` that also admits `{error}`. Inputs are described, the server sends instructions, and results add a plain summary block.
2. **Parallel delegation (#17).** `cpb_run_parallel` and `cpb run-parallel` run 2–8 OpenRouter tasks, two at a time, under one shared cap with worst-case reservations. See `docs/parallel-delegation.md`.
3. **Actual cost (#18).** `GET /api/v1/generation?id=` fills `costCheck`. A failed lookup is `unknown`, never zero. See `docs/actual-cost.md`.
4. **Claude verification kit (#19).** `scripts/claude-live-verify.mjs` is a dry run unless paid mode gets an exact approved run count and a ceiling.
5. **Routing fixes found live (#20, #21).** Provider fallback is on for the same model. The `max_price` ceiling now comes from the cheapest three healthy, tool-capable hosts instead of the catalog price. The catalog price equaled a down host's rate, which caused HTTP 429. Routing is cheapest-first. With no healthy host, the task is BLOCKED before inference.

## Live evidence (approved 2026-12-06, `evidence/live-2026-12-06`)

- **Native parents:** Luna High and Sol Medium (Codex 0.174) each got a plain-language request. Each called `cpb_prepare` then one `cpb_run`, with the correct cap, step limit and review mode, and no retry. This fixes the earlier Luna failures at the parent layer. Both children failed with `RATE_LIMITED`, caused by the price-ceiling bug fixed in #21. Their costs show as unknown. Child success through a native parent on the fixed code has not been run.
- **Parallel batch (fixed code):** 2 DeepSeek v4.1 Flash tasks, $0.02 shared cap, both `COMPLETED`. The outputs matched the facts after trimming the trailing newline the model dropped. The actual cost from `/generation` matched the reported cost for every request with a normal inference key: $0.0000915 in total.

## Offline

The full suite has 225 tests, 23 existing external skips and 0 failures.

## Not verified

- **Claude adapter live.** Ethan uses a Claude subscription only, with no API key. Subscription routes stay blocked under Anthropic's prior-approval guidance, so the adapter remains experimental. The dry run passes 9 of 9 checks.
- Live cancellation inside a batch, and a native parent delegating to Claude.

## Rules

No paid or live call without Ethan's approval for that specific run, including the run count and cap. Never stage the untracked " 2" iCloud duplicates; stage explicit paths only. Use one branch and PR per item, with Ethan as author.
