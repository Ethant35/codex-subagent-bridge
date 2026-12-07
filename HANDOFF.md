# Handoff: current state

Author: Ethan. Updated 2026-12-06.

## Released

Latest release: [v1.3.2](https://github.com/Ethant35/codex-subagent-bridge/releases/tag/v1.3.2). Its records are `RELEASE_ARTIFACT.json`, `PUBLICATION_VERIFICATION.json` and `evidence/production-1.3.2`. Cut a new release only when Ethan asks.

## Unreleased on main (PRs #16–#19)

1. **Parent tool reliability.** `cpb_run` takes the `cpb_prepare` arguments plus `maxSpendUsd` and `userApprovedSpend: true`, so parents no longer copy the envelope. Every tool declares an `outputSchema` that also admits `{error}`. Inputs are described. The server sends instructions. Results add a plain summary block. `cpb_delegate` is unchanged.
2. **Parallel delegation.** `cpb_run_parallel` and `cpb run-parallel` run 2–8 independent OpenRouter tasks, two at a time, under one shared cap. Spend uses worst-case reservations that settle to the reported cost. Each task reports and cancels on its own. Shared write targets are refused. See `docs/parallel-delegation.md`.
3. **Actual cost.** After each OpenRouter run, `GET /api/v1/generation?id=` fills `costCheck` (reported vs actual). A failed lookup is `unknown`, never zero. See `docs/actual-cost.md`.
4. **Claude verification kit.** `scripts/claude-live-verify.mjs` is a dry run by default. Paid mode needs `--live --approved-runs N --max-total-usd X`. The adapter stays experimental. Subscription routes stay blocked. See `docs/claude-live-verification.md`.

## Verified (offline only)

The full suite has 221 tests, 23 existing external skips and 0 failures. No paid or live call was made. Coverage:

- a synthetic text-only parent through prepare → run → review;
- consent refusals and output-schema validation;
- shared-cap refusal (5 of 5 repeated runs), single-task cancellation and unknown cost;
- every failure-as-unknown path in the cost lookup;
- the Claude kit's dry run (9 of 9 option and subscription-block checks) and all of its approval gates.

## Not verified (needs Ethan's approval per run)

- **Native Codex parent with `cpb_run`.** Offline tests cannot show that a given parent model now succeeds. Codex 0.174 code mode reads `outputSchema`. That comes from binary strings, not a documented contract.
- **Live parallel batch and live `/generation` lookup.** OpenRouter docs mention a management-key 403. If a normal key is refused, the run shows `unknown`.
- **Claude API-key adapter live.** No `ANTHROPIC_API_KEY` is set here. The proposed plan is 10 runs (5 checks × SDK/CLI) on `claude-haiku-5-5`, at $0.02 per run with a $0.10 ceiling. A native Codex parent delegating to Claude is not covered.

## Rules

No paid or live call without Ethan's approval for that specific run, including the run count and spending cap. Never stage the untracked " 2" iCloud duplicates; stage explicit paths only. Use one branch and PR per item, with Ethan as author.
