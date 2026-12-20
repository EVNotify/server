import { Sync } from '../../logs/schemas/sync.schema';
import {
  effectiveNotificationEvents,
  NotificationPreference,
} from '../../settings/notification-events';
import { Settings } from '../../settings/schemas/settings.schema';
import { NOTIFICATION_EVENT as Event } from '../entities/notification-event.entity';
import { Occurrence } from './notification.models';

export const DELIVERY_LIFETIME = 24 * 60 * 60 * 1000;
export const LEASE_TIME = 2 * 60 * 1000;
export const PROVIDER_TIMEOUT = 30_000;

const preferences: Partial<Record<Event, NotificationPreference>> = {
  [Event.THRESHOLD_REACHED]: 'thresholdReached',
  [Event.CHARGE_ABORTED]: 'chargeAborted',
  [Event.CHARGING_OFFLINE]: 'chargingOffline',
  [Event.LOG_FINISHED]: 'logFinished',
  [Event.WEEKLY_SUMMARY]: 'weeklySummary',
};

export function eventEnabled(event: Event): boolean {
  return (
    event === Event.THRESHOLD_REACHED ||
    (preferences[event] !== undefined &&
      (process.env.NOTIFICATION_EVENT_HANDLERS ?? '')
        .split(',')
        .map((value) => value.trim())
        .includes(event))
  );
}

export function optedIn(
  settings: Settings | null,
  occurrence: Occurrence,
): boolean {
  const preference = preferences[occurrence.eventType];
  if (
    !preference ||
    !effectiveNotificationEvents(settings?.notificationEvents)[preference]
  ) {
    return false;
  }
  const activation = settings?.notificationOptedInAt?.[preference];
  if (!activation) {
    return occurrence.eventType === Event.THRESHOLD_REACHED;
  }
  return new Date(activation) < (occurrence.eligibleAt ?? occurrence.eventAt);
}

export function pushEnabled() {
  return process.env.PUSH_NOTIFICATIONS_ENABLED === 'true';
}

export function finiteSoc(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  );
}

export function sampleSoc(
  sync: Pick<Sync, 'socDisplay' | 'socBMS'>,
): number | undefined {
  if (finiteSoc(sync.socDisplay)) {
    return sync.socDisplay;
  }
  return finiteSoc(sync.socBMS) ? sync.socBMS : undefined;
}

export function duplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 11000
  );
}
