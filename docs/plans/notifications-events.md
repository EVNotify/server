# Notification preferences and remaining events

## Summary and prerequisites

Add event opt-ins and the missing email/Telegram alerts after implementing the
[delivery foundation](notifications-delivery.md). [Push](notifications-push.md)
will use the same event intents and preferences later. This is a proposed plan,
not an implemented API or a statement of production support.

Inspected baseline: `eecc2b15906fd4ccb0159f583dd369537619f0e8` in
`EVNotify/server`. The event enum already names threshold, aborted-charge,
log-finished, reminder, and QR-request events, but only threshold delivery is
implemented. There is no weekly-summary handler or QRNotify request flow.

## Settings API and compatibility

Extend the existing authenticated `GET /settings/:akey` and
`PATCH /settings/:akey` with `notificationEvents`:

```json
{
  "notificationEvents": {
    "thresholdReached": true,
    "chargeAborted": false,
    "chargingOffline": false,
    "logFinished": false,
    "weeklySummary": false,
    "qrChargeRequest": false
  }
}
```

- Return effective defaults on GET for old and new accounts. Existing threshold
  alerts stay enabled; every new event defaults to disabled. A configured email
  or Telegram link alone must never opt an account into a new event.
- Allow partial nested PATCHes and update only supplied event fields, using
  dotted MongoDB updates so concurrent changes do not replace the entire object.
  Omitted fields remain unchanged. Reject null/nonboolean values and unknown
  nested event names. Keep existing email, threshold, language, and link fields.
- Add nested DTO validation and serialization, the settings-field allowlist
  entry, Swagger documentation, and selected-field GET support. Preserve the
  owner authentication and account isolation of the existing routes.
- Keep the legacy `logSummary` field readable as an alias of the effective
  `logFinished` preference, so clients can send a GET response back unchanged.
  Its historical stored default of true is not consent to new delivery. Explicit boolean PATCHes to `logSummary` also set
  `notificationEvents.logFinished`; nested-only updates mirror that value into
  `logSummary`. Reject a PATCH that explicitly supplies contradictory values.
  Stored legacy values are never backfilled into an opt-in automatically.
- Event preferences apply to all configured delivery channels. Do not introduce
  a separate matrix of per-channel event settings in this phase. Recheck opt-ins
  before delivery and cancel pending attempts after opt-out.
- Record when each new event is opted into. Occurrences before that opt-in are
  ineligible, including backfilled sessions; disabling and re-enabling must not
  replay old events. An unchanged true value does not reset its activation time.
- Keep SoC thresholds as percentages from 10 through 100. The Flutter app already
  converts range to SoC; a separate server-side range threshold is unnecessary.

## Event definitions and data flow

| Preference         | Event                    | Trigger and stable occurrence key                                           |
| ------------------ | ------------------------ | --------------------------------------------------------------------------- |
| `thresholdReached` | `THRESHOLD_REACHED`      | Existing crossing rule; charging log ID.                                    |
| `chargeAborted`    | `CHARGE_ABORTED`         | Confirmed stop below target; charging log ID.                               |
| `chargingOffline`  | `CHARGING_OFFLINE` (new) | Fresh charging telemetry becomes stale; last fresh charging sample ID/time. |
| `logFinished`      | `LOG_FINISHED`           | Finalized charging/driving session; log ID.                                 |
| `weeklySummary`    | `WEEKLY_SUMMARY` (new)   | Previous UTC calendar week; its Monday start date.                          |
| `qrChargeRequest`  | `QR_CHARGE_REQUEST`      | Future validated QR request ID; blocked prerequisite below.                 |

### Charge stops and connectivity loss

- Capture the last known charging state, finite SoC, source sample time, receipt
  time, and active charging log in persistent account notification state. Update
  it atomically only with a newer sample. Duplicate or delayed historical samples
  must not reset freshness, reopen a charge, or trigger an old stop.
- A live sample is fresh if its timestamp is valid and no more than five minutes
  old relative to server receipt. Device clocks can run ahead, so treat a future
  timestamp as the receipt time for notification decisions. Preserve history
  ingestion of other samples; exclude them from live notification decisions.
- Emit `CHARGE_ABORTED` when fresh telemetry confirms `charging: false` after
  `charging: true`, and the latest valid SoC is below the threshold saved at stop
  time. Missing charging flags do not mean false; missing SoC suppresses an abort.
  Do not infer a stop from power sign, zero power, or connectivity loss.
- Use `LOG_OUTDATED_SECONDS_TIMEOUT` (currently 300 seconds) for the separate
  offline warning. On the existing 30-second scheduler, enqueue it once at or
  after five minutes without a new fresh sample if the last known state was
  charging. The message must say charging status is unknown, not that it stopped.
- Track an outage independently of the log status: the existing cron can finish
  a stale log, which must not remove or duplicate its offline-warning occurrence.
  A newer fresh sample ends the outage; another later gap may produce a new one.
  Fresh `charging: false` after an outage may independently confirm a charge stop.
- Perform per-account state transitions and intent creation idempotently across
  concurrent uploads and scheduler instances. Recover committed transitions
  whose intents have not yet been accepted using the delivery recovery mechanism.

### Session and weekly summaries

- Ensure session end metadata is persisted before accepting `LOG_FINISHED`
  notification work. Reuse the existing finish paths for charge/drive transitions
  and inactivity; distinguish a timeout-ended session from a confirmed charge
  stop in the wording. Unknown sessions with no useful data produce no summary.
- Summarize session type, dates, available SoC endpoints, duration, and available
  distance/energy totals. Preserve zero values; omit missing/invalid measurements
  and never render them as zero. Re-fetch finalized data if processing is delayed.
- Run weekly scheduling at **Monday 09:00 UTC**, with no account timezone field.
  Cover the preceding Monday 00:00 UTC through the current Monday 00:00 UTC,
  start inclusive and end exclusive. Include finalized charge/drive sessions
  whose end time falls in that window; do not split cross-week sessions.
- Weekly content includes session counts and available distance/charged-energy/
  discharged-energy totals. Omit a total when any contributing session lacks the
  corresponding measurement. Send no report for an empty week; make no estimates
  across missing data. Do not include routes or coordinates in notification text.
- Use a persisted unique account/week intent so repeated cron runs or restarts
  cannot duplicate a report. Catch up missed runs for up to 24 hours after the
  scheduled time, only for accounts opted in before that week's scheduled run.

### QRNotify prerequisite

- Keep QR delivery blocked and its preference false until a separate QRNotify
  product/API specification defines QR ownership, scan/request authorization,
  consent, request lifetime, and abuse limits. Reject attempts to enable
  `qrChargeRequest` with a clear validation error while unavailable.
- Do not create a speculative public QR endpoint in this work. Define the future
  internal input as a validated request ID, owner account, and creation time;
  never deliver directly from arbitrary scanner-supplied recipient information.
- Once that prerequisite exists, dispatch `QR_CHARGE_REQUEST` through the same
  opt-in, idempotency, localization, and per-channel delivery pipeline. Future
  tests must cover ownership, repeated requests, expiry, and rate limits.
- `CHARGE_REMINDER` is not one of the app's requested event controls. Leave it
  unimplemented; defining a new reminder product is outside these plans.

## Verification and acceptance

- Settings tests: legacy documents, effective defaults, explicit opt-in/out,
  selected-field GET, partial updates, invalid types, unknown nested fields,
  concurrent updates, `logSummary` alias conflicts, and cross-account rejection.
- Table-driven stop/offline tests: valid zero SoC, missing fields, exact target,
  confirmed stop, five-minute boundary, delayed/duplicate/out-of-order samples,
  future timestamps, recovery, second outages, and cron/session-finish races.
- Summary tests: metadata persistence ordering, duplicate finish events, missing
  metrics, counter resets, timezone-independent UTC boundaries, sessions spanning
  weeks, empty weeks, multiple scheduler instances, catch-up, and opt-in timing.
- Add English, German, and Spanish email templates, subjects, and Telegram text
  for each implemented event; verify English fallback and no secret-bearing text.
- Exercise ingestion through real log/settings services with isolated MongoDB,
  mocked delivery providers, and controlled clocks. Run focused Jest suites with
  `--runInBand`, existing authentication/log/settings regressions, and the build.

## Migration and rollout

Make all implemented events available automatically. Missing preferences use the
defaults above so users choose whether to enable new alerts. Verify a controlled
opt-in, delivery, and opt-out for each event. QRNotify requires its separate
request flow.

The current Flutter cleanup does not send these preferences and must keep its
upcoming controls disabled. A later app change can enable supported controls
after the corresponding server version is deployed; offline-warning and weekly
opt-ins need explicit UI support. This plan authorizes no client change or deploy.
