# Actual cost check (OpenRouter)

Each OpenRouter completion response reports a cost. After every OpenRouter run that sent at least one request, the bridge also asks OpenRouter what each request actually cost. It shows both values.

- Endpoint: `GET https://openrouter.ai/api/v1/generation?id=<generation id>` with `Authorization: Bearer $OPENROUTER_API_KEY`. The bridge reads `data.total_cost` (USD). Source: the OpenRouter API reference for [Get a generation](https://openrouter.ai/docs/api/api-reference/generations/get-generation), checked 2026-12-06.
- The run record gets `costCheck: {source, reportedUsd, actualUsd, status, generations[], checkedAt}`. `status` is `matched`, `differs` or `unknown`. Run summaries, human output and `cpb diagnose` show the actual cost next to the reported cost. Parallel batches add `actualSpendUsd`.
- **Unknown is never zero.** `actualUsd` is `null` if any lookup fails, a request had no generation ID, or a request failed or was cancelled before it returned an ID. A failed lookup can come from an auth error, a persistent 404, malformed data, a mismatched ID or the deadline. A real `total_cost` of 0 stays 0.
- The lookup is free metadata. It runs after the run outcome is fixed, so it never changes a run's state. A short-lived 404, 429 or 5xx is retried after 0.5, 1, 2 and 3 seconds. One 10-second deadline covers all lookups for the run. Connection errors are not retried.
- The OpenRouter reference lists a 403 for "management key" permission. This bridge has not verified live that a normal inference key may read its own generations. If OpenRouter refuses, the run shows `unknown`.
- This is the generation's recorded cost, not an invoice reconciliation.
