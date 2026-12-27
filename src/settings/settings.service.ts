import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'crypto';
import { Model } from 'mongoose';
import { FIELDS, SettingDto } from './dto/setting.dto';
import { SOC_THRESHOLD_DEFAULT } from './entities/setting.entity';
import {
  NOTIFICATION_EVENT_DEFAULTS,
  notificationEventPatch,
} from './notification-events';
import { Settings } from './schemas/settings.schema';

@Injectable()
export class SettingsService {
  constructor(
    @InjectModel(Settings.name) private settingsModel: Model<Settings>,
  ) {}

  async notificationSettings(akey: string): Promise<Settings | null> {
    return this.settingsModel.findOne({ akey }).lean();
  }

  async findOne(akey: string, field?: string): Promise<SettingDto> {
    // logSummary mirrors an event preference, so it needs both stored fields.
    const projection =
      field === 'logSummary' ? 'logSummary notificationEvents' : field;
    let settings = await this.settingsModel
      .findOne({ akey })
      .select(projection);
    if (!settings) {
      await this.settingsModel.init();
      try {
        settings = await this.settingsModel.findOneAndUpdate(
          { akey },
          { $setOnInsert: { akey } },
          {
            upsert: true,
            new: true,
            setDefaultsOnInsert: true,
            projection,
          },
        );
      } catch (error) {
        if (error?.code !== 11000) {
          throw error;
        }
        settings = await this.settingsModel
          .findOne({ akey })
          .select(projection);
      }
    }
    const dto = new SettingDto(
      settings,
      !field || field === 'notificationEvents' || field === 'logSummary',
    );
    if (field === 'logSummary') {
      delete dto.notificationEvents;
    } else if (field === 'notificationEvents') {
      delete dto.logSummary;
    }
    return dto;
  }

  async update(
    akey: string,
    object: SettingDto,
    expectedTelegram?: number,
  ): Promise<SettingDto> {
    const events = notificationEventPatch(
      object.notificationEvents,
      object.logSummary,
    );
    const set: Record<string, unknown> = {
      socThreshold: {
        $cond: [
          { $eq: [{ $type: '$socThreshold' }, 'missing'] },
          SOC_THRESHOLD_DEFAULT,
          '$socThreshold',
        ],
      },
      logSummary: {
        $cond: [
          { $eq: [{ $type: '$logSummary' }, 'missing'] },
          true,
          '$logSummary',
        ],
      },
    };

    for (const field of FIELDS) {
      if (field !== 'notificationEvents' && object[field] !== undefined) {
        set[field] = { $literal: object[field] };
      }
    }

    for (const [field, enabled] of Object.entries(events)) {
      const current = {
        $ifNull: [
          '$notificationEvents.' + field,
          NOTIFICATION_EVENT_DEFAULTS[field],
        ],
      };
      set['notificationEvents.' + field] = { $literal: enabled };
      if (enabled) {
        const activation = 'notificationOptedInAt.' + field;
        set[activation] = {
          $cond: [
            { $eq: [current, false] },
            '$$NOW',
            { $ifNull: ['$' + activation, '$$REMOVE'] },
          ],
        };
      }
    }

    if (events.logFinished !== undefined) {
      set.logSummary = { $literal: events.logFinished };
    }

    for (const channel of ['email', 'telegram'] as const) {
      if (object[channel] === undefined) {
        continue;
      }
      const unchanged = {
        $eq: [
          { $ifNull: ['$' + channel, null] },
          { $literal: object[channel] },
        ],
      };
      const version = channel + 'DestinationVersion';
      const since = channel + 'DestinationSince';
      set[version] = {
        $cond: [
          unchanged,
          { $ifNull: ['$' + version, '$$REMOVE'] },
          randomUUID(),
        ],
      };
      set[since] = {
        $cond: [unchanged, { $ifNull: ['$' + since, '$$REMOVE'] }, '$$NOW'],
      };
    }

    await this.settingsModel.init();
    const filter =
      expectedTelegram === undefined
        ? { akey }
        : { akey, telegram: expectedTelegram };
    const update = [{ $set: set }];
    let settings: Settings;
    try {
      settings = await this.settingsModel.findOneAndUpdate(filter, update, {
        upsert: expectedTelegram === undefined,
        new: true,
      });
    } catch (error) {
      if (error?.code !== 11000) {
        throw error;
      }
      settings = await this.settingsModel.findOneAndUpdate(filter, update, {
        new: true,
      });
    }
    return new SettingDto(settings, true);
  }
}
