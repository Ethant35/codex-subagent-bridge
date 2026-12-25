# Parallel delegation

Use parallel delegation to run 2 to 8 independent OpenRouter tasks under one spending cap that you approve once.

- MCP: `cpb_run_parallel` with `tasks` (each item takes the same fields as `cpb_prepare`), `maxSpendUsd` and `userApprovedSpend: true`.
- CLI: `cpb run-parallel --task a.json --task b.json --max-spend 0.05 --consent-spend [--json]`.

## Shared cap

The cap covers the whole batch. Each task may use any part of it, but the total cannot exceed it. Before each provider request, the bridge reserves that request's worst-case cost, based on the input size estimate and the `max_tokens` limit, from the shared pool. When the response arrives, the reserved amount is replaced with the provider-reported cost. If the cost is unknown (missing cost field, network failure, or cancellation while the request is in flight), the full reservation stays charged. Reservation is synchronous, so two tasks can never claim the same remaining money. A task that cannot reserve its next request stops as `BLOCKED` / `BUDGET_EXHAUSTED`. Its siblings continue.

The batch result reports `reportedSpendUsd`, the sum of provider-reported costs. It is `null` when any cost is unknown, never zero. It also reports `committedSpendUsd`, the upper bound charged against the cap. As with single runs, the cap is an application limit, not an invoice guarantee.

## Independence and concurrency

The bridge refuses a batch with `BATCH_PATH_CONFLICT` before it creates any state if two tasks write the same file or if one task reads a file another task writes. Names that differ only in letter case or Unicode form count as the same file. Run dependent tasks in sequence instead.

At most two tasks run at once. This matches the store's two execution slots. Each task's `maxRuntimeMs` clock starts when that task starts. Other processes that share `CPB_HOME` compete for the same two slots.

## Per-task results and cancellation

Every task keeps its own run record, workspace, review proposal and cancellation marker. Its record includes `batch: {id, index, size, sharedCapUsd}`. `cpb cancel RUN_ID` cancels only that task. The other tasks finish normally, and their records and published files are unaffected. Cancelling the whole MCP request, closing the connection, or sending SIGINT (Ctrl-C) or SIGTERM to the process, cancels every unfinished task. Queued tasks then send no provider request. The result lists one run per task, in input order. The MCP result has `isError: true` only when no task succeeded.
