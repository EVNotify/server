# Reliable notification delivery

## Summary and implementation order

Make the existing charging-threshold email and Telegram alerts reliable before
adding more events or push. This document is a proposed implementation plan;
creating it does not change notification delivery.

Inspected baseline: `eecc2b15906fd4ccb0159f583dd369537619f0e8` in
`EVNotify/server`. Recheck affected code when starting implementation. Follow this
plan first, then [event preferences and alerts](notifications-events.md), then
[push delivery](notifications-push.md).

## Current implementation

- [NotificationHandler](../../src/notifications/handler/notifications.handler.ts)
  handles only `THRESHOLD_REACHED`. Its event callback does not await dispatch,
  and dispatch does not await either delivery strategy. The surrounding catch
  cannot handle asynchronous rejections.
- `thresholdReached` is written before delivery, and its read/check/write is not
  atomic. Concurrent syncs can send duplicates; failed sends can be lost.
- [EmailStrategy](../../src/notifications/strategies/email.strategy.ts) does not
  await Resend. [TelegramStrategy](../../src/notifications/strategies/telegram.strategy.ts)
  does not check for a linked recipient or await `sendMessage()`.
- SoC selection uses `socDisplay || socBMS`, which discards a valid display value
  of zero. Log metadata listeners also run asynchronously, so notification
  decisions can observe incomplete session metadata.

## Implementation

### Event acceptance and eligibility

- Preserve the existing rule: one threshold occurrence per charging session that
  starts below the target and reaches it. Use finite, valid SoC values and
  null-aware display/BMS fallback. Missing measurements must not become zero.
- Persist the metadata needed for eligibility before evaluating notifications;
  await metadata writes rather than relying on event-listener registration order.
  Keep parsing and session classification unchanged outside those ordering fixes.
- Introduce a MongoDB-backed notification intent with a unique index on
  `(akey, eventType, occurrenceKey)`. For threshold alerts the occurrence is the
  log ID. Store the event time, necessary measurement snapshot, and dispatch
  progress. Do not persist account authentication tokens in the intent.
- Insert the intent idempotently before updating the legacy `thresholdReached`
  timestamp. Keep that timestamp for compatibility; it must not suppress a
  previously accepted intent's unsent channels.
- Await durable intent acceptance from sync/finish handlers, using awaited
  `emitAsync()` or an explicitly awaited notification service call. Do not wait
  for external email or Telegram requests in the sync HTTP request.
- Add recovery for persisted eligible logs whose intent was not accepted before
  a crash. Run it on startup and once per minute using an overlapping persistent
  checkpoint; recompute eligibility from stored ordered samples and use the same
  unique occurrence key. Do not rely on in-memory event emission for recovery.

### Per-channel delivery

- Expand intents into durable delivery records with a unique key on
  `(intentId, channel, recipientKey)`. Expansion must be repeatable after partial
  completion. A missing email or Telegram chat creates no delivery for that
  channel and does not prevent another configured channel from receiving it.
- Keep pending, leased, sent, skipped, and failed states independently per
  recipient. Use an atomic claim with a two-minute lease and a claim ID; completion
  updates must match that claim so an expired worker cannot overwrite a newer one.
- Use the existing Nest scheduler to claim due records every 30 seconds. Reclaim
  expired leases after restarts. Multiple server instances must share the same
  database claims; no in-memory-only deduplication or new queue service is needed.
- Make strategy methods return awaited delivery results. Treat Resend's returned
  `error` as a failed send, even if its promise resolves. Await Telegram delivery.
  Give provider calls a 30-second timeout.
- Attempt delivery at most five times: immediately, then after 1, 5, 15, and 60
  minutes. Retry timeouts, rate limits, and temporary provider failures. Respect
  provider `Retry-After` when longer. Stop retrying after 24 hours or on a permanent
  recipient/configuration failure. Do not resend channels already marked sent.
- Recheck account existence, current channel destination, and, once implemented,
  event preferences before each attempt. Skip a delivery if its destination has
  been removed or changed; do not redirect an old event to a new recipient.
- Resolve account credentials required by the existing email unsubscribe link
  only while rendering a send. Preserve the existing unsubscribe endpoint.
- Keep English, German, and Spanish templates and Telegram text, with English
  fallback. A missing template must produce an observable failed delivery rather
  than silently recording success.
- Log event IDs, channel, attempt, and sanitized failure category. Never log
  account tokens, unsubscribe URLs, email addresses, chat IDs, or provider bodies.

### Delivery guarantees and interfaces

- The internal strategy contract changes from `void` to an awaited result; its
  result must distinguish provider acceptance, permanent failure, and retryable
  failure. No app-facing API or settings payload change is needed in this phase.
- Delivery is at least once after durable acceptance, with local duplicate
  suppression. A provider may accept a send immediately before a process crashes;
  retries can duplicate that send. Use provider idempotency keys where supported,
  but do not claim exactly-once delivery across email and Telegram.

## Verification and acceptance

- Test threshold crossings, exact equality, zero SoC, BMS fallback, invalid data,
  non-charging sessions, and sessions already above the target at their start.
- Test simultaneous syncs and two workers against isolated MongoDB: one intent,
  one record per recipient, exclusive claims, and rejection of stale completions.
- Test email-only, Telegram-only, both channels, and no recipients. An unlinked
  Telegram account must not result in a Telegram API call.
- Mock Resend resolved errors and rejected promises, Telegram rejections,
  rate-limiting, timeouts, permanent failures, retry exhaustion, and template
  fallback. Assert no unhandled promise rejections or secret-bearing logs.
- Simulate crashes after history persistence, intent acceptance, partial channel
  expansion, and leasing. Recovery must enqueue missing work without resending
  already successful channels. Document the provider-acceptance crash limitation.
- Verify unlinking, destination changes, and account deletion suppress pending
  delivery. Run the existing log, settings, authentication, and unsubscribe tests.
- Run targeted Jest tests with `--runInBand` and `npm run build`. Use an isolated
  test database and mocked providers; tests must send no real notifications.

## Migration and rollout

- Create unique indexes before enabling workers. Choose and persist a deployment
  activation timestamp; recovery must never enqueue historical occurrences from
  before that timestamp. Preserve existing `thresholdReached` values and use
  pre-deployment started sessions only for future, not-yet-recorded crossings.
- Deploy intent acceptance/recovery before enabling provider dispatch. Verify one
  controlled threshold send per configured channel, plus retry and suppression.
- Monitor queued age, success/failure counts, retries, and expired leases. To stop
  delivery, disable workers while retaining intents and existing data. No data
  deletion, production notification, or deployment is authorized by this plan.
