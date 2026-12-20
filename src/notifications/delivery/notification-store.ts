import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Account } from '../../account/schemas/account.schema';
import { SettingsService } from '../../settings/settings.service';
import {
  CONTROL_MODEL,
  INTENT_MODEL,
  Intent,
  NotificationControl,
  Occurrence,
} from './notification.models';
import { duplicateKey, eventEnabled, optedIn } from './notification-policy';

@Injectable()
export class NotificationStore {
  private indexes?: Promise<void>;

  constructor(
    @InjectModel(INTENT_MODEL) private readonly intents: Model<Intent>,
    @InjectModel(CONTROL_MODEL)
    private readonly controls: Model<NotificationControl>,
    @InjectModel(Account.name) private readonly accounts: Model<Account>,
    private readonly settings: SettingsService,
  ) {}

  async control(key: string): Promise<NotificationControl> {
    this.indexes ??= this.intents
      .createIndexes()
      .then(() => undefined)
      .catch((error) => {
        this.indexes = undefined;
        throw error;
      });
    await this.indexes;
    try {
      return await this.controls
        .findOneAndUpdate(
          { _id: key },
          { $setOnInsert: { activatedAt: new Date() } },
          { upsert: true, new: true },
        )
        .lean();
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
      return this.controls.findById(key).lean();
    }
  }

  async owner(akey: string): Promise<Types.ObjectId | undefined> {
    const account = await this.accounts.findOne({ akey }).select('_id').lean();
    return account?._id;
  }

  async accept(
    akey: string,
    accountId: Types.ObjectId,
    occurrence: Occurrence,
  ): Promise<boolean> {
    if (!eventEnabled(occurrence.eventType)) {
      return false;
    }
    const activation = await this.control('notifications');
    if (
      (occurrence.eligibleAt ?? occurrence.eventAt) < activation.activatedAt
    ) {
      return false;
    }

    const key = {
      akey,
      eventType: occurrence.eventType,
      occurrenceKey: occurrence.occurrenceKey,
    };
    const accepted = await this.intents.findOne(key).select('accountId').lean();
    if (accepted) {
      return accepted.accountId.equals(accountId);
    }
    const [owner, settings] = await Promise.all([
      this.owner(akey),
      this.settings.notificationSettings(akey),
    ]);
    if (!owner?.equals(accountId) || !optedIn(settings, occurrence)) {
      return false;
    }
    try {
      await this.intents.updateOne(
        { ...key, accountId },
        { $setOnInsert: { ...occurrence, expanded: false } },
        { upsert: true },
      );
      return true;
    } catch (error) {
      if (duplicateKey(error)) {
        return !!(await this.intents.exists({ ...key, accountId }));
      }
      throw error;
    }
  }

  async checkpoint(date: Date, key = 'notifications'): Promise<void> {
    await this.controls.updateOne(
      { _id: key },
      { $max: { checkpointAt: date } },
    );
  }
}
