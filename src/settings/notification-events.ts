import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, ValidateIf } from 'class-validator';
import { BadRequestException } from '@nestjs/common';

export class NotificationEventsDto {
  @ApiPropertyOptional({ default: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  thresholdReached?: boolean;

  @ApiPropertyOptional({ default: false })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  chargeAborted?: boolean;

  @ApiPropertyOptional({ default: false })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  chargingOffline?: boolean;

  @ApiPropertyOptional({ default: false })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  logFinished?: boolean;

  @ApiPropertyOptional({ default: false })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  weeklySummary?: boolean;

  @ApiPropertyOptional({ default: false })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  qrChargeRequest?: boolean;
}

export const NOTIFICATION_EVENT_DEFAULTS = {
  thresholdReached: true,
  chargeAborted: false,
  chargingOffline: false,
  logFinished: false,
  weeklySummary: false,
  qrChargeRequest: false,
};

export type NotificationPreference = keyof typeof NOTIFICATION_EVENT_DEFAULTS;

export function effectiveNotificationEvents(events?: NotificationEventsDto) {
  return Object.fromEntries(
    Object.entries(NOTIFICATION_EVENT_DEFAULTS).map(([field, fallback]) => [
      field,
      field === 'qrChargeRequest' ? false : (events?.[field] ?? fallback),
    ]),
  ) as Required<NotificationEventsDto>;
}

export function notificationEventPatch(
  value: unknown,
  logSummary?: boolean,
): NotificationEventsDto {
  if (
    value !== undefined &&
    (value === null || typeof value !== 'object' || Array.isArray(value))
  ) {
    throw new BadRequestException('notificationEvents must be an object');
  }

  const events: NotificationEventsDto = {};
  for (const [field, enabled] of Object.entries(value ?? {})) {
    if (
      !Object.prototype.hasOwnProperty.call(
        NOTIFICATION_EVENT_DEFAULTS,
        field,
      ) ||
      typeof enabled !== 'boolean'
    ) {
      throw new BadRequestException(
        'Invalid notificationEvents field or value',
      );
    }
    events[field] = enabled;
  }

  if (events.qrChargeRequest === true) {
    throw new BadRequestException('QR charge requests are unavailable');
  }

  if (typeof logSummary === 'boolean') {
    if (events.logFinished !== undefined && events.logFinished !== logSummary) {
      throw new BadRequestException(
        'logSummary and notificationEvents.logFinished must agree',
      );
    }
    events.logFinished = logSummary;
  }
  return events;
}
