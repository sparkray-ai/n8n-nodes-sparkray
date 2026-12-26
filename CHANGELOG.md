# Changelog

## 0.2.2 - 2026-12-26

### Changed

- Hardened polling backoff, jitter, and `Retry-After` handling, added credential-scoped TTL caches for model lookups, and switched multi-item execution to a sliding concurrency pool.

### Fixed

- Deduplicated concurrent binary uploads via singleflight, cloned cached model entries to prevent cross-item mutation, and guarded concurrency parameter reads.

## 0.2.1 - 2026-12-25

### Fixed

- Implement `webhookMethods.default` (`checkExists`, `create`, `delete`) on `SparkRayTrigger` to satisfy n8n Verified Community Nodes (`@n8n/community-nodes/webhook-lifecycle-complete`) without ESLint suppressions.

## 0.2.0 - 2026-12-21

### Added

- Task > Get Many (cursor pagination, Return All / Limit, state, model and date filters), Task > Retry (quoted and checked before the new task is created), Task > Delete Content and Task > Download Output (fresh links by output key).
- Account > Get Usage.
- SparkRay Trigger node with a SparkRay (sparkray.ai) Webhook API credential. It verifies `X-SparkRay-Signature` over the raw body (HMAC-SHA256 of `"<timestamp>.<raw body>"`, constant-time compare), accepts `X-SparkRay-Previous-Signature` during a secret rotation, and enforces a timestamp tolerance (default 300 s).
- "Allow Any Price" option and "Custom Idempotency Key" option on paid operations.
- Errors of both API dialects expose the HTTP status, code, type, reason and request ID; a missing key permission is named as such.
- `examples/http-request-webhook.json`, and tests for every example workflow.

### Changed

- Tasks are created, read, listed and purged on the unified endpoints (`/v1/tasks…`). Quotes, retries, balance, usage, uploads and download links stay on `/api/v1`.
- The spend guard reads `amountUsd` (falling back to `amount`) and `maxAmountUsd`, compares the worst case with exact decimal math, and sends the quoted amount as `expectedCost`. A quote without a usable amount, a failed quote, or a missing limit now blocks the spend.
- "Max Cost per Item (USD)" must be above 0; 0 no longer means "no limit" (use "Allow Any Price").
- A price change (409) fails the item. The node no longer quotes again and resubmits.
- The Idempotency-Key also covers the quoted amount and the webhook URL, so a changed request never reuses a key.
- Retries follow one bounded policy: two retries with exponential backoff and jitter (0.5 s base, 8 s cap), `Retry-After` honored up to 60 s, never for 402 / 403 / 404 / 409 or "too many active tasks". Chat requests are resent only after a 429 rate limit.
- Polling backs off from 2 s to 5 s; the default wait ends one minute after the task's deadline. A wait timeout carries the task ID.
- Downloads happen only for succeeded tasks whose content is still present, and output lists are read from the common result keys.
- The credential test reads the free model list (`GET /v1/models`), which needs no key permission.
- "Callback URL" is now labeled "Webhook URL" and sent as `webhookUrl`.
- The HTTP Request templates quote first, check the price in a Code node, and run the paid step only after an explicit opt-in.

### Removed

- The `quoteId` and `maxCharge` quote fields, the server-side `wait` parameter, the "Retention (Seconds)" option and the ignored-parameters output, none of which are part of the API.

### Fixed

- Money comparisons no longer use floating point.
- Failure hints no longer state charging outcomes the API does not guarantee; the task's `cost` and `settled` fields are shown instead.

## 0.1.0 - 2026-12-09

- Initial public release of `@sparkray/n8n-nodes-sparkray`.
- Supports image, video, audio, and chat generation workflows in n8n with automatic USD cost quotes and `Idempotency-Key` safety.
