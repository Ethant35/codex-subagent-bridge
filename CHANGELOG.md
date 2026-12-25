# Changelog

## Unreleased

- Use prompt caching for Claude models on OpenRouter tasks that have file tools. Each turn resends the whole conversation, and later turns now read it at the lower cache rate. Budget reservations use the higher cache-write rate. If any listed host has no known cache-write rate, a task with a spending cap runs without caching. `provider_response` events record cached and cache-write tokens.
- Refuse a parallel batch when two tasks name one file with different letter case or Unicode form. Before, on a normal macOS volume, a later task could silently overwrite an earlier task's paid edit.
- Stop queued batch tasks on SIGINT or SIGTERM, and when an MCP client closes. Before, the signal cancelled only the two active tasks, and the batch then started its queued paid tasks.
- Save a run's outcome before the actual-cost lookup. Before, a process that stopped during the lookup (up to 10 seconds) left finished work recorded as `OWNER_LOST`. The saved actual cost is unknown until the lookup ends. A review decision made during the lookup is kept.
- Report a batch's actual cost as unknown when a task spent money and then failed to finalize. Before, that task counted as $0. Two requests with one generation ID also make the total unknown.
- Create each run record in one step. Before, a crash during creation could leave a run folder with no record, and then `cpb runs` failed with `STORE_CORRUPT`.
- Remove a dead owner's unmasked `capability.json` when its run is marked `OWNER_LOST`.
- Add offline stress and crash tests for shared caps, process kills at every file rename, and cost accounting.
- Report a deliberate refusal's own code when the CLI output shows one, for example `CLAUDE_UNEXPECTED_TOOL` instead of `PROCESS_CALLBACK_FAILED`.
- Add a permanent offline suite for the Claude CLI adapter. A fake `claude` drives the real tool server through read, forbidden write, invalid model, mid-run cancel and edit-review-apply.
- Fix run records corrupted by secret masking (`STORE_CORRUPT`). Harmless settings such as `GIT_CREDENTIAL_HELPER=store` or `MAX_OUTPUT_TOKENS=2026` no longer mask matching text, IDs, timestamps or paths. Real secrets are masked as before. A task whose masked record could not be read back is refused with `RECORD_NOT_STORABLE` before any provider request.
- Fix OpenRouter routing when the cheapest host is down. `max_price` was pinned to the catalog price, which equaled the cheapest host's rate, so every healthy host was excluded and requests returned HTTP 429. Both approved native-parent checks on 2026-12-06 hit this. The ceiling now comes from the cheapest three healthy, tool-capable hosts. Budget reservations use that ceiling, routing is cheapest-first, a failed lookup keeps the catalog price, and no healthy host means BLOCKED before inference.
- Allow OpenRouter provider fallback among hosts of the same model, under the existing `max_price` ceiling. A live native-parent check on 2026-12-06 failed with `RATE_LIMITED` from one upstream host while dozens of other hosts were healthy. The bridge still makes no inference retries, sends no alternate model list and rejects a changed model.
- Add `cpb_run`, the paid second step for native parents. It takes the same arguments as `cpb_prepare` plus `maxSpendUsd` and `userApprovedSpend: true`, so parents no longer copy the generated envelope between calls. `cpb_delegate` is unchanged for complete envelopes.
- Declare an `outputSchema` for every parent tool, describe every `cpb_prepare`/`cpb_run` input field, and send MCP server instructions that state the two-step flow and where the result is.
- Add a second plain-text summary block to each result (state, run ID, reported cost, review steps and the child output). The first text block stays the exact JSON of `structuredContent`.
- Return execution errors from `cpb_delegate` and `cpb_run` as structured error results.
- Add parallel delegation: `cpb_run_parallel` (MCP) and `cpb run-parallel` (CLI) run 2-8 independent OpenRouter tasks, two at a time, under one shared cap. Each request reserves its worst-case cost from the shared pool and settles to the reported cost; unknown costs stay charged in full. Each task reports separately and can be cancelled alone. Batches that share write targets are refused. See [docs/parallel-delegation.md](docs/parallel-delegation.md).
- Output schemas also admit the `{ error }` shape, because MCP clients validate `structuredContent` on error results too.
- After each OpenRouter run, look up each request's actual cost through `GET /api/v1/generation?id=` and store `costCheck` next to the reported cost. A failed lookup is `unknown` (`null`), never zero. Shown in run summaries, human output, `cpb diagnose` and batch totals. See [docs/actual-cost.md](docs/actual-cost.md).
- Add `scripts/claude-live-verify.mjs`, a gated verification kit for the experimental Claude API-key adapter. The default is a free dry run that checks the restricted SDK options and the subscription block, then prints the exact plan. Paid mode requires `--live --approved-runs N --max-total-usd X`. See [docs/claude-live-verification.md](docs/claude-live-verification.md).

## 1.3.2 — 2026-10-29

- Return matching redacted MCP structured and text results for preparation and delegation. Native parents can access task/result fields directly; existing text clients remain supported.
- Preserve provider, spend, permission, review/apply and cancellation behavior.


## 1.3.1 — 2026-10-29

- Resolve parent aliases in `CPB_HOME` before creating run workspace paths; still reject a symlink at the store directory or unsafe permissions.
- Add `proposedPaths` to review-mode run results and records. Keep `changedPaths` for files published to the project and show proposed files in human output.
- Expose Claude diagnostic support as `support.apiKeyStatus` so the status remains visible without relaxing credential redaction.
- Correct the Operations update command to v1.3.0 and explain the v1.2.1 rollback compatibility limit.

## 1.3.0 — 2026-10-28

- Add opt-in review before apply, persistent proposals, exact before/after display, token-bound apply, and discard.
- Reject changed proposals and conflicting project edits; retain per-file journals and originals after interrupted apply.
- Keep Codex connection optional in first-use guidance; show a hidden-input credential command and an existing-directory correction.
- Block Claude CLI subscription delegation pending provider approval, alongside the existing SDK block. API-key adapters remain experimental and live-unverified.
- Preserve automatic publication for existing envelopes. New review records require the new code; use a separate state directory for evaluation.

Offline verification only for this release; no new paid model calls. Live provider evidence remains historical from v1.2.1. See [release verification](docs/readiness/production-1.3.0.md).

## 1.2.1 — 2026-10-27

- Make `doctor --human` readable while preserving the JSON interface.
- Show provider-specific credential setup before a paid guided run when the credential is missing.
- Explain how to fix an authorized input path that does not exist.
- Avoid initializing the run store for setup and other commands that do not need persistent state.
- Add a repository-local, explicit-path verification procedure and journey map.

Local tests, installed-package operations, OpenRouter CLI and native Codex MCP checks passed on the supported platform. Consult the completed version1.2.1 `PUBLICATION_VERIFICATION.json` record for final public-download verification. See [Readiness](READINESS.md) and [Guided onboarding](docs/onboarding.md) for current evidence and support limits.

## 1.2.0

- Add a release-first, replayable CLI onboarding path with task and ID generation.
- Add project MCP preview and explicit trust, preserving unrelated settings.
- Require an explicit finite cap and spending consent for each guided run.
- Add read-only MCP preparation and opt-in human output for existing commands.
- Preserve experimental Claude and existing platform qualification limits.

Author: Ethan

## 1.1.0

- Replace source files atomically per file; retain original bytes and a progress journal for interrupted publication. Add read-only `recovery` inspection.
- Add private sample generation, offline task validation and reduced shareable diagnostics.
- Reject corrupt/unsafe state instead of hiding records; validate scheduler schema and preserve v1.0.0 upgrade compatibility. History now defaults to 100 results and supports exclusive cursors, with a maximum of 1,000 per page. Existing all-history clients must paginate.
- Fix FIFO hangs, slot reservation, cancellation polling and final persistence/cleanup error paths.
- Reject unknown provider pricing and malformed response shapes before further inference or tool execution. Accept structured pricing overrides using conservative token rates and an explicit zero request-price routing ceiling. Charged POSTs remain unretried.
- Add controlled fault, generated pagination, real CLI/MCP, offline backup/rollback, dependency, static-analysis and performance evidence. These checks do not substitute for live provider tests.
- Qualify only the recorded macOS arm64 / Node 22.13.1 local OpenRouter use. Claude remains experimental. Linux and other Node/platform combinations are not qualified by this release.

## 1.0.0

Initial bounded CLI/MCP bridge with OpenRouter live evidence and implemented, live-unverified Claude SDK/CLI adapters. See ACCEPTANCE.md for historical evidence.
