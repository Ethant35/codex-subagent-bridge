# Handoff: current state

Author: Ethan. Updated 2026-12-06.

## Released

Latest release: [v1.3.2](https://github.com/Ethant35/codex-subagent-bridge/releases/tag/v1.3.2). Release records: `RELEASE_ARTIFACT.json`, `PUBLICATION_VERIFICATION.json`, `evidence/production-1.3.2`. Cut a new release only when Ethan asks.

## Unreleased on main

1. **Parent tool reliability.** A new `cpb_run` takes the same arguments as `cpb_prepare` plus `maxSpendUsd` and `userApprovedSpend: true`. Parents no longer copy the generated envelope. All three tools declare `outputSchema`. Every prepare/run input field is described. The server sends MCP instructions. Each result adds a plain-text summary. `cpb_delegate` still accepts complete envelopes.
2. **Parallel delegation.** `cpb_run_parallel` (MCP) and `cpb run-parallel` (CLI) run 2-8 independent OpenRouter tasks under one shared cap, two at a time. Spend uses worst-case reservations that settle to reported cost. Each task has its own record and can be cancelled alone. See `docs/parallel-delegation.md`.
3. **Actual cost check.** After each OpenRouter run, the bridge calls `GET /api/v1/generation?id=` for every request and stores `costCheck` (reported vs actual, `matched`/`differs`/`unknown`). A failed lookup is `unknown`, never zero. See `docs/actual-cost.md`.

## Verified

The offline suite passes: 218 tests, 23 external skips, zero failures. `tests/mcp-parent.test.mjs` runs a synthetic text-only parent through prepare → run → `AWAITING_REVIEW` → `cpb review` with a stubbed OpenRouter. It also checks the consent refusals and the declared schemas. The SDK client validates each result against its `outputSchema`. `tests/parallel.test.mjs` covers the shared-cap refusal, single-task cancellation, unknown cost and path conflicts. It also covers the MCP and CLI batch paths. It passed 5 of 5 repeated runs. `tests/actual-cost.test.mjs` covers the endpoint, retry, mismatch, zero cost and every failure-as-unknown path. It also checks that the outcome stays unchanged.

## Not verified

- No live native-Codex parent has used `cpb_run`. Earlier Luna failures happened before any bridge call or while extracting text. Offline tests cannot prove that a given model now succeeds. Codex 0.174 code mode reads the tool output schema, which is why `outputSchema` was added. That reading comes from the binary strings, not from a documented contract.
- Whether a normal OpenRouter inference key can read `/generation` is not verified live. The docs mention a management-key 403. If the key is refused, the run shows `unknown`.
- Claude API-key adapters remain experimental and live-unverified. Subscription routes stay blocked.

## Rules

No paid or live call without Ethan's approval for that specific run, including the run count and spending cap. Do not stage the untracked " 2" iCloud duplicate files. Use a branch and PR per item, with Ethan as author.
