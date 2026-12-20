# Push notification delivery with FCM

## Summary and prerequisites

Add Android and iOS push through Firebase Cloud Messaging after the
[delivery foundation](notifications-delivery.md) and
[event preferences](notifications-events.md). Reuse their intents, opt-ins,
per-recipient tracking, retry policy, and acceptance tests. This is a proposed
server/client contract, not an implemented endpoint or permission request.

Inspected server baseline: `eecc2b15906fd4ccb0159f583dd369537619f0e8`.
The server has a `PUSH` strategy enum entry but no FCM provider, device registry,
or token API. The Flutter app uses Firebase services but has no
`firebase_messaging` integration. Its Push control is deliberately unavailable.

## Registration API and ownership

Add owner-authenticated routes under the existing notification API:

| Method and route                                            | Request                                                            | Response                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `PUT /notifications/:akey/installations/:installationId`    | `{ "token": "FCM_TOKEN", "platform": "android", "enabled": true }` | `200` with installation ID, platform, and enabled state; no token. |
| `DELETE /notifications/:akey/installations/:installationId` | No body.                                                           | `204`, including an already absent installation.                   |

- Require the existing account authorization header and exact `akey` ownership.
  No guest or share-code access. Validate installation IDs as UUIDs, platform as
  `android` or `ios`, token as a nonempty string of at most 4096 characters, and
  `enabled` as an explicit boolean. Reject unknown body fields.
- Store owner, installation ID, token, platform, enabled state, update time, and
  provider-invalidated time in a dedicated collection. Uniquely index token and
  installation ID globally, and index the owner for account-scoped queries. Do
  not reuse the unrelated settings `device` field.
- PUT is idempotent. The owner can rotate a token for their installation; pending
  deliveries targeting its old token must be skipped. `enabled: false` suppresses
  future and pending sends without unlinking email or Telegram.
- A token or installation ID already belonging to another account cannot be
  reassigned by this endpoint; return `409`. The client must unregister before
  account switching, or obtain a fresh FCM token and installation ID if old-account
  cleanup was impossible. Never expose the other owner's identity.
- DELETE can remove only that owner's registration. Account deletion removes its
  registrations and suppresses pending sends. Return no raw tokens from APIs or
  logs, including validation and provider errors.
- Extend Swagger and API tests without changing email unsubscribe or Telegram
  subscription endpoints. The app's existing settings PATCH remains compatible.

## Delivery and configuration

- Add the Firebase Admin SDK and initialize one FCM client using deployment
  application-default credentials and the correct Firebase project. Document
  environment configuration using placeholders; commit no service-account keys.
- Configure Firebase/APNs credentials for iOS and verify project/bundle/package
  identifiers against the app's Android and iOS Firebase configuration. Keep push
  registration and dispatch behind a `PUSH_NOTIFICATIONS_ENABLED` configuration
  flag defaulting to false; disabled registration returns `503` without mutation.
- For an enabled event, expand one push delivery per active, enabled installation
  using the foundation's unique `(intentId, channel, recipientKey)` constraint.
  Key the recipient by installation and token version so rotation invalidates
  old pending work rather than silently retargeting it.
- Immediately before sending, recheck account, registration, token version,
  enabled state, and current event preference. One failed installation must not
  block other installations or the account's email/Telegram deliveries.
- Implement a push strategy with the same awaited outcome contract. Retry
  transient FCM/rate-limit failures through the shared worker. On
  `registration-token-not-registered`, invalidate only the matching stored token
  version; never invalidate a newer rotation. Treat other permanent errors as
  delivery failures without endlessly retrying. Configuration-wide failures must
  be observable without logging tokens or disabling unrelated valid devices.
- Set an explicit one-hour FCM message TTL, capped by the intent's remaining
  24-hour delivery lifetime. Do not send expired intents. Provider acceptance
  marks a delivery sent; it is not proof of device display or a user opening it.
- Localize title/body for English, German, and Spanish with English fallback.
  Use a generic event description suitable for a lock screen. Data may contain
  `eventId`, `eventType`, and an optional owned `logId`; never include credentials,
  email addresses, chat IDs, locations, raw telemetry, or unsubscribe URLs.
- The app fetches detailed content through its normal authenticated APIs after a
  tap. Notification IDs support duplicate suppression; transport delivery cannot
  guarantee exactly-once device display.

## Later Flutter integration

Implement in a separate app change after the server contract is available:

- Add `firebase_messaging`, platform setup, Android notification channel handling,
  and iOS/APNs setup. Ask for permission only after an explicit Push activation.
  Denial or an unavailable server must not display Push as active.
- Generate and persist an installation UUID. Register the FCM token only after
  consent; update it on rotation. Deactivation sends `enabled: false`, and logout
  attempts DELETE before discarding account credentials. Regardless of network
  success, remove the old FCM token locally and clear notification UI on logout
  or account switching so an old registration is not reused for a new account.
- Handle foreground, background, and cold-start taps. Fetch and display content
  only for the currently authenticated owner; never render another account's
  notification data after an account switch. Deduplicate by event ID and avoid
  double display from both the SDK and app handlers.
- Keep unsupported events, including blocked QRNotify integration, unavailable.
  Push activation changes this installation's delivery channel, not event opt-ins.

## Verification and rollout

- Route tests cover missing/invalid authentication, cross-account access,
  validation, idempotent PUT/DELETE, rotation, enable/disable, token conflicts,
  account removal, and disabled-feature behaviour using isolated MongoDB.
- Provider-mocked tests cover multiple devices/channels, retryable/permanent
  errors, invalidation races, deleted registrations, opted-out events, expiry,
  localization fallback, and payload/log contents. No unit test sends real pushes.
- Run focused Jest suites with `--runInBand`, existing notification/settings/auth
  regressions, and `npm run build`.
- Before public rollout, use a dedicated staging Firebase project and consenting
  Android/iOS test devices to verify permissions, foreground/background/terminated
  delivery, taps, token refresh, denial, deactivation, logout, and account switching.
- Deploy the registry and provider disabled, verify staging, then enable server
  registration/dispatch before releasing the app activation control. Turning the
  flag off must suppress pending push sends while leaving email/Telegram intact.
  Retain registration and delivery data for diagnosis; no production send,
  deployment, client implementation, or credential change is authorized here.
