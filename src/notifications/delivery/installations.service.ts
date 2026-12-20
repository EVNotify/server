import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'crypto';
import { Model, Types } from 'mongoose';
import { Account } from '../../account/schemas/account.schema';
import {
  INSTALLATION_MODEL,
  Installation,
  Platform,
} from './notification.models';
import { duplicateKey, pushEnabled } from './notification-policy';
import { NotificationStore } from './notification-store';

export interface InstallationInput {
  token: string;
  platform: Platform;
  enabled: boolean;
}

@Injectable()
export class InstallationsService {
  private indexes?: Promise<void>;
  private orphanCursor?: Types.ObjectId;

  constructor(
    @InjectModel(INSTALLATION_MODEL)
    private readonly installations: Model<Installation>,
    @InjectModel(Account.name) private readonly accounts: Model<Account>,
    private readonly store: NotificationStore,
  ) {}

  async ready() {
    this.indexes ??= this.installations
      .createIndexes()
      .then(() => undefined)
      .catch((error) => {
        this.indexes = undefined;
        throw error;
      });
    await this.indexes;
  }

  async put(akey: string, installationId: string, input: InstallationInput) {
    if (!pushEnabled()) {
      throw new ServiceUnavailableException('Push registration is unavailable');
    }
    await this.ready();
    const accountId = await this.store.owner(akey);
    if (!accountId) {
      throw new NotFoundException('Account unavailable');
    }
    const token = { $literal: input.token };
    const rotated = { $ne: [{ $ifNull: ['$token', null] }, token] };
    const changed = {
      $or: [
        rotated,
        { $ne: ['$enabled', input.enabled] },
        { $ne: ['$platform', input.platform] },
      ],
    };
    const key = { installationId, accountId };
    const update = [
      {
        $set: {
          akey: { $literal: akey },
          token,
          platform: input.platform,
          enabled: input.enabled,
          updatedAt: '$$NOW',
          destinationSince: { $cond: [changed, '$$NOW', '$destinationSince'] },
          tokenVersion: { $cond: [changed, randomUUID(), '$tokenVersion'] },
          invalidatedAt: { $cond: [rotated, null, '$invalidatedAt'] },
        },
      },
    ];
    let installation: Installation;
    try {
      installation = await this.installations.findOneAndUpdate(key, update, {
        upsert: true,
        new: true,
      });
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
      // A concurrent first registration by the same owner can be retried as an update.
      try {
        installation = await this.installations.findOneAndUpdate(key, update, {
          new: true,
        });
      } catch (retryError) {
        if (!duplicateKey(retryError)) {
          throw retryError;
        }
      }
      if (!installation) {
        throw new ConflictException(
          'Token or installation is already registered',
        );
      }
    }
    return {
      installationId: installation.installationId,
      platform: installation.platform,
      enabled: installation.enabled,
    };
  }

  async remove(akey: string, installationId: string): Promise<void> {
    const accountId = await this.store.owner(akey);
    if (accountId) {
      await this.installations.deleteOne({ accountId, installationId });
    }
  }

  async forOccurrence(accountId: Types.ObjectId, eventAt: Date) {
    return this.installations
      .find({
        accountId,
        enabled: true,
        invalidatedAt: null,
        destinationSince: { $lt: eventAt },
      })
      .select('installationId tokenVersion')
      .lean();
  }

  async forDelivery(accountId: Types.ObjectId, recipientKey: string) {
    const [installationId, tokenVersion] = recipientKey.split(':');
    return this.installations
      .findOne({
        accountId,
        installationId,
        tokenVersion,
        enabled: true,
        invalidatedAt: null,
      })
      .lean();
  }

  async invalidate(installation: Installation) {
    await this.installations.updateOne(
      { _id: installation._id, tokenVersion: installation.tokenVersion },
      { $set: { invalidatedAt: new Date() } },
    );
  }

  async removeOrphans() {
    const rows = await this.installations
      .find(this.orphanCursor ? { _id: { $gt: this.orphanCursor } } : {})
      .select('accountId')
      .sort({ _id: 1 })
      .limit(200)
      .lean();
    if (rows.length === 0) {
      this.orphanCursor = undefined;
      return;
    }
    const accountIds = rows.map((row) => row.accountId);
    const accounts = await this.accounts
      .find({ _id: { $in: accountIds } })
      .select('_id')
      .lean();
    const active = new Set(accounts.map((account) => account._id.toString()));
    const orphanIds = rows
      .filter((row) => !active.has(row.accountId.toString()))
      .map((row) => row._id);
    if (orphanIds.length) {
      await this.installations.deleteMany({ _id: { $in: orphanIds } });
    }
    this.orphanCursor = rows[rows.length - 1]._id;
  }
}
