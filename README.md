<p align="center">
  <a href="http://evnotify.com/" target="blank"><img src="https://play-lh.googleusercontent.com/WWiksoDe8DSu6G_tGsEQyoeM7HMVFUGBjmkHILEqEUQ7T0OvwHQR11I3so7aNRAgRw=w240-h480" width="200" alt="EVNotify Logo" /></a>
</p>

## Description

[EVNotify](https://evnotify.com) backend of new [v3](https://github.com/EVNotify/v3) app.

## Installation

```bash
$ npm install
```

## Prerequisites

The backend requires Node.JS.

It is recommended to use the LTS version (18.16.0).

Other versions might work as well.

As a database system, MongoDB is required (v6 recommended).

## Configuration

In order to be able to run the server properly,
a few things needs to be set up first.

Copy the `.env.example` file to `.env`.

Adjust the variable values based to your needs.

## Running the server

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Home Assistant telemetry

`GET /integrations/homeassistant/:akey?includeLocation=false` uses the existing
`Authorization: <akey> <token>` header and responds with
`{ premium, premiumUntil, data }`. Free accounts receive only `data.soc`,
`timestamp`, and `updatedAt`. SOC uses display SOC, falling back to BMS SOC;
zero is preserved. Accounts without uploads receive `soc: null` and no timestamps.

Active Premium adds the existing vehicle telemetry fields. GPS coordinates,
altitude, and accuracy additionally require `includeLocation=true`. Entitlement
is checked on every request; expiry returns the free subset rather than an
authentication error. Responses use `Cache-Control: no-store`. Existing app APIs
are unchanged. The standalone Home Assistant integration polls once per minute.

Deploy this endpoint before releasing the integration. Verify both tiers using
disposable accounts, including expiry/renewal and location opt-in. The endpoint's
HTTP tests use mocked services and do not require MongoDB:

```bash
npm test -- --runInBand integrations/homeassistant.controller.spec.ts
```

## TripNotify live updates

Owners can list and manage all their own trips, including scheduled and expired
ones. Guest access still follows each share's dates, Premium status, and access
after expiry setting.

Shared history selects sessions by their recorded sample timestamps, including
delayed uploads created after the share ends when historical access is retained.
Samples are limited to `start <= timestamp < end`. Displayed session dates include
the selected samples and are clamped to the sharing window. Partial-session
measurements are recalculated from those samples without changing the stored
log. Missing measurements are omitted from the response, and the website shows
"–" instead of a misleading zero. Trip totals are omitted when any contributing
session lacks the necessary measurements. Energy uses the difference between
recorded counters inside the window; values between samples or across the window
boundaries are not estimated.

The bundled website lives in `public/tripnotify/index.html` and is served at
`/frontend/tripnotify/?code=SHARE_CODE`. It sends the required socket credentials
and displays live connection errors separately from trip-loading errors.

Socket.IO clients must supply the trip's share code when connecting:

```ts
const socket = io(serverUrl, { auth: { code: shareCode } });
socket.on(`route-update:${shareCode}`, ({ logId, data }) => {
  // Handle this trip's update.
});
socket.on('connect_error', (error) => {
  // Unauthorized shares receive the generic message "Unauthorized".
});
```

Each connection receives only its authorized share's updates. Reconnect with a new
connection to switch shares. Live delivery requires an active trip and active
owner Premium; permissions are checked again before each update. Each sample must
also have a valid timestamp within `start <= timestamp < end`; uploading old data
during an active share does not authorize sharing it. When location
sharing is disabled, updates include only timestamp and allowed battery/charging
telemetry, including temperature readings. Historical access after a trip ends
does not extend live delivery.

**Deployment:** update consuming clients to send `auth.code` before deploying this
server change. Clients that omit it will be rejected. There is no unrestricted
compatibility fallback. See the [implementation plan](docs/plans/tripnotify-socket-privacy.md).

## Test

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```
