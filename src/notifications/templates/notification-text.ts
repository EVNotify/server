import { Injectable } from '@nestjs/common';
import { LANGUAGES } from '../../settings/entities/language.entity';
import { TranslatorService } from '../../translator/translator.service';
import { Intent } from '../delivery/notification.models';
import { NOTIFICATION_EVENT as Event } from '../entities/notification-event.entity';

const summaryFields = [
  'startDate',
  'endDate',
  'durationMinutes',
  'startSoc',
  'endSoc',
  'distanceKm',
  'chargedKwh',
  'dischargedKwh',
];

@Injectable()
export class NotificationText {
  constructor(private readonly translator: TranslatorService) {}

  message(intent: Intent, language?: LANGUAGES) {
    const values = intent.values ?? {};
    const event = intent.eventType.toLowerCase();
    const prefix = 'telegram.message.';
    const lines = [
      this.translator.translate(prefix + event, language, {
        ...values,
        ...(intent.eventType === Event.LOG_FINISHED
          ? {
              session: this.translator.translate(
                prefix + 'session.' + values.sessionType,
                language,
              ),
            }
          : {}),
      }),
    ];
    if (intent.eventType === Event.LOG_FINISHED) {
      if (values.finishReason === 'timeout') {
        lines.push(
          this.translator.translate(prefix + 'session.timeout', language),
        );
      }
      this.appendFields(lines, values, summaryFields, language);
    } else if (intent.eventType === Event.WEEKLY_SUMMARY) {
      this.appendFields(
        lines,
        values,
        ['distanceKm', 'chargedKwh', 'dischargedKwh'],
        language,
      );
    }
    return lines.join('\n');
  }

  private appendFields(
    lines: string[],
    values: Record<string, number | string>,
    fields: string[],
    language?: LANGUAGES,
  ) {
    for (const field of fields) {
      if (values[field] !== undefined) {
        lines.push(
          this.translator.translate(
            'telegram.message.summary.' + field,
            language,
            { value: values[field] },
          ),
        );
      }
    }
  }
}
