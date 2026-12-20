import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { STATUS } from '../../logs/entities/status.entity';
import { TYPE } from '../../logs/entities/type.entity';
import { Log } from '../../logs/schemas/log.schema';
import { Settings } from '../../settings/schemas/settings.schema';
import { NOTIFICATION_EVENT as Event } from '../entities/notification-event.entity';
import { DELIVERY_LIFETIME, eventEnabled } from './notification-policy';
import { NotificationStore } from './notification-store';
import { weeklySummary } from './summaries';

export function weeklyWindow(now: Date) {
  const end = new Date(now);
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() - ((end.getUTCDay() + 6) % 7));
  const scheduledAt = new Date(+end + 9 * 60 * 60 * 1000);
  if (now < scheduledAt || +now >= +scheduledAt + DELIVERY_LIFETIME) {
    return undefined;
  }
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 7);
  return { start, end, scheduledAt };
}

@Injectable()
export class WeeklyScheduler {
  private readonly logger = new Logger(WeeklyScheduler.name);
  private running = false;

  constructor(
    @InjectModel(Log.name) private readonly logs: Model<Log>,
    @InjectModel(Settings.name) private readonly settings: Model<Settings>,
    private readonly store: NotificationStore,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async run(now = new Date()) {
    const window = weeklyWindow(now);
    if (!window || this.running || !eventEnabled(Event.WEEKLY_SUMMARY)) {
      return;
    }

    this.running = true;
    const { start, end, scheduledAt } = window;
    try {
      const activation = await this.store.control('notifications');
      const control = await this.store.control('weekly-summary');
      if (
        scheduledAt < activation.activatedAt ||
        control.checkpointAt >= scheduledAt
      ) {
        return;
      }

      const eligible = this.settings
        .find({
          'notificationEvents.weeklySummary': true,
          'notificationOptedInAt.weeklySummary': { $lt: scheduledAt },
        })
        .select('akey')
        .lean();
      for await (const { akey } of eligible.cursor()) {
        const [owner, logs] = await Promise.all([
          this.store.owner(akey),
          this.logs
            .find({
              akey,
              status: STATUS.FINISHED,
              type: { $in: [TYPE.CHARGE, TYPE.DRIVE] },
              endDate: { $gte: start, $lt: end },
            })
            .lean(),
        ]);
        if (owner && logs.length) {
          await this.store.accept(akey, owner, {
            eventType: Event.WEEKLY_SUMMARY,
            occurrenceKey: start.toISOString().slice(0, 10),
            eventAt: scheduledAt,
            values: weeklySummary(logs, start, end),
          });
        }
      }
      await this.store.checkpoint(scheduledAt, 'weekly-summary');
    } catch {
      this.logger.error('Weekly notifications could not be prepared');
    } finally {
      this.running = false;
    }
  }
}
