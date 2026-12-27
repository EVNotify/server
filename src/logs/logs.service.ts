import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { NotificationIntake } from '../notifications/delivery/notification-intake';
import { duplicateKey } from '../notifications/delivery/notification-policy';
import { MetadataHandler } from './handler/metadata';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { LastSyncDto } from './dto/last-sync.dto';
import { LogDto } from './dto/log.dto';
import { SyncDto } from './dto/sync.dto';
import { UpdateLogDto } from './dto/update-log.dto';
import {
  LOG_DATA_SYNCED_EVENT,
  LOG_FINISHED_EVENT,
  LOG_OUTDATED_SECONDS_TIMEOUT,
} from './entities/log.entity';
import { STATUS } from './entities/status.entity';
import { LogMissingSyncDataException } from './exceptions/log-missing-sync-data.exception';
import { LogNotExistsException } from './exceptions/log-not-exists.exception';
import { LastSync } from './schemas/last-sync.schema';
import { Log } from './schemas/log.schema';
import { Sync } from './schemas/sync.schema';
import { TYPE } from './entities/type.entity';
import { LogNotRunningException } from './exceptions/log-not-running.exception';
import { HISTORY_TYPE } from './entities/history-type.entity';
import { PremiumService } from '../premium/premium.service';
import { LogRequiresPremiumException } from './exceptions/log-requires-premium.exception';

@Injectable()
export class LogsService {
  private readonly logger = new Logger(LogsService.name);

  constructor(
    @InjectModel(Log.name) private logModel: Model<Log>,
    @InjectModel(LastSync.name) private lastSyncModel: Model<LastSync>,
    private readonly premiumService: PremiumService,
    private readonly eventEmitter: EventEmitter2,
    private readonly metadata: MetadataHandler,
    private readonly notifications: NotificationIntake,
  ) {}

  private removeUnsetSyncFields(sync: Sync): Sync {
    for (const field in sync) {
      if (sync[field] == null) {
        delete sync[field];
      }
    }

    return sync;
  }

  private logIndexes?: Promise<void>;

  private versionFilter(log: Log) {
    return {
      _id: log._id,
      status: STATUS.RUNNING,
      __v: log.__v ?? { $exists: false },
    };
  }

  private async currentLog(akey: string, now: Date): Promise<Log | null> {
    this.logIndexes ??= this.logModel
      .createIndexes()
      .then(() => undefined)
      .catch((error) => {
        this.logIndexes = undefined;
        throw error;
      });
    await this.logIndexes;

    const cutoff = new Date(+now - LOG_OUTDATED_SECONDS_TIMEOUT * 1000);
    const active = await this.logModel
      .findOne({ akey, notificationActive: true })
      .lean();
    if (active) {
      if (active.status !== STATUS.RUNNING) {
        // Older servers finish sessions without clearing the active marker.
        await this.logModel.updateOne(
          { _id: active._id, status: { $ne: STATUS.RUNNING } },
          { $unset: { notificationActive: 1 } },
          { timestamps: false },
        );
        return null;
      }
      if (active.updatedAt > cutoff) {
        return active;
      }
      await this.finishSession(active, 'timeout', now);
      return null;
    }

    const legacy = await this.logModel
      .findOne(
        { akey, status: STATUS.RUNNING, updatedAt: { $gt: cutoff } },
        null,
        { sort: { startDate: 'desc' } },
      )
      .lean();
    try {
      if (legacy) {
        return await this.logModel
          .findOneAndUpdate(
            this.versionFilter(legacy),
            { $set: { notificationActive: true } },
            { new: true, timestamps: false },
          )
          .lean();
      }
      return (
        await this.logModel.create({ akey, notificationActive: true })
      ).toObject();
    } catch (error) {
      if (duplicateKey(error)) {
        return null;
      }
      throw error;
    }
  }

  async finishSession(
    log: Log,
    reason: 'transition' | 'timeout',
    now = new Date(),
  ) {
    const finished = await this.logModel
      .findOneAndUpdate(
        this.versionFilter(log),
        {
          $set: {
            ...this.metadata.endMetadata(log, now),
            status: STATUS.FINISHED,
            notificationFinishReason: reason,
            notificationFinishedPending: true,
          },
          $unset: { notificationActive: 1 },
          $inc: { __v: 1 },
        },
        { new: true },
      )
      .lean();
    if (finished) {
      try {
        await this.notifications.finished(finished);
      } catch {
        // The pending marker lets the recovery scan retry this session.
        this.logger.warn('Session notification deferred to recovery');
      }
      this.eventEmitter.emit(LOG_FINISHED_EVENT, finished);
    }
  }

  async lastSync(akey: string): Promise<LastSyncDto> {
    const lastSync = await this.lastSyncModel.findOne({ akey });

    return new LastSyncDto(lastSync);
  }

  async findRunning(akey: string): Promise<LogDto> {
    const log = await this.logModel
      .findOne({ akey, status: STATUS.RUNNING })
      .select('-history');

    if (!log) {
      throw new LogNotRunningException();
    }

    return Promise.resolve(new LogDto(log));
  }

  async findLogsWithinDateRange(
    akey: string,
    start: Date,
    end: Date,
  ): Promise<Log[]> {
    // Session dates track server activity; delayed samples may belong to an
    // earlier sharing window. Match their recorded times instead.
    return this.logModel.aggregate<Log>([
      { $match: { akey } },
      {
        $match: {
          $expr: {
            $anyElementTrue: [
              {
                $map: {
                  input: { $ifNull: ['$history', []] },
                  as: 'entry',
                  in: {
                    $let: {
                      vars: {
                        timestamp: {
                          $convert: {
                            input: '$$entry.timestamp',
                            to: 'date',
                            onError: null,
                            onNull: null,
                          },
                        },
                      },
                      in: {
                        $and: [
                          { $gte: ['$$timestamp', start] },
                          { $lt: ['$$timestamp', end] },
                        ],
                      },
                    },
                  },
                },
              },
            ],
          },
        },
      },
      { $project: { history: 0 } },
      { $sort: { startDate: -1 } },
    ]);
  }

  async findAll(akey: string, type?: TYPE): Promise<LogDto[]> {
    const logs = this.logModel
      .find({ akey })
      .select('-history')
      .sort({ startDate: 'desc' });

    if (type != null) {
      logs.where({ type });
    }

    const isPremium = await this.premiumService.getExpiryDate(akey);

    const logsToReturn = [];

    (await logs).forEach((log) => {
      if (log.status === STATUS.RUNNING && !isPremium) {
        // Skip running logs for non-premium users
      } else {
        logsToReturn.push(log);
      }
    });

    return Promise.resolve(logsToReturn.map((log) => new LogDto(log)));
  }

  async findOne(akey: string, id: string): Promise<LogDto> {
    const log = await this.logModel
      .findOne({ akey, _id: id })
      .select('-history');

    if (!log) {
      throw new LogNotExistsException();
    }

    if (log.status === STATUS.RUNNING) {
      const isPremium = await this.premiumService.getExpiryDate(akey);

      if (!isPremium) {
        throw new LogRequiresPremiumException();
      }
    }

    return Promise.resolve(new LogDto(log));
  }

  async findOneWithHistory(
    akey: string,
    id: string,
    type: HISTORY_TYPE = HISTORY_TYPE.ALL,
  ): Promise<Sync[]> {
    let history = [];

    const logStatus = await this.logModel
      .findOne({ akey, _id: id })
      .select('status');

    if (!logStatus) {
      throw new LogNotExistsException();
    }

    if (logStatus.status === STATUS.RUNNING) {
      const isPremium = await this.premiumService.getExpiryDate(akey);

      if (!isPremium) {
        throw new LogRequiresPremiumException();
      }
    }

    switch (type) {
      case HISTORY_TYPE.ALL:
        const logWithAllHistory = await this.logModel
          .findOne({ akey, _id: id })
          .select('history');

        if (!logWithAllHistory) {
          throw new LogNotExistsException();
        }

        history = logWithAllHistory.history;
        break;
      case HISTORY_TYPE.LOCATION_DATA:
        const logWithLocationHistory = await this.logModel.aggregate([
          {
            $match: { akey, _id: new Types.ObjectId(id) },
          },
          {
            $project: {
              _id: 0,
              history: {
                $filter: {
                  input: '$history',
                  as: 'entry',
                  cond: {
                    $and: [
                      {
                        $in: [
                          { $type: '$$entry.latitude' },
                          ['double', 'int', 'long'],
                        ],
                      },
                      {
                        $in: [
                          { $type: '$$entry.longitude' },
                          ['double', 'int', 'long'],
                        ],
                      },
                    ],
                  },
                },
              },
            },
          },
        ]);

        history = logWithLocationHistory.map((entry) => entry.history)[0];
        break;
      case HISTORY_TYPE.BATTERY_DATA:
        const logWithBatteryHistory = await this.logModel.aggregate([
          {
            $match: { akey, _id: new Types.ObjectId(id) },
          },
          {
            $project: {
              _id: 0,
              history: {
                $filter: {
                  input: '$history',
                  as: 'entry',
                  cond: {
                    $or: [
                      {
                        $in: [
                          { $type: '$$entry.socDisplay' },
                          ['double', 'int', 'long'],
                        ],
                      },
                      {
                        $in: [
                          { $type: '$$entry.socBMS' },
                          ['double', 'int', 'long'],
                        ],
                      },
                      {
                        $in: [
                          { $type: '$$entry.dcBatteryPower' },
                          ['double', 'int', 'long'],
                        ],
                      },
                    ],
                  },
                },
              },
            },
          },
        ]);

        history = logWithBatteryHistory.map((entry) => entry.history)[0];
        break;
      default:
        break;
    }

    return history;
  }

  async update(
    akey: string,
    id: string,
    updateLogDto: UpdateLogDto,
  ): Promise<LogDto> {
    const log = await this.logModel.findOneAndUpdate(
      {
        akey,
        _id: id,
      },
      { $set: updateLogDto, $inc: { __v: 1 } },
      {
        new: true,
      },
    );

    return Promise.resolve(new LogDto(log));
  }

  async syncData(
    akey: string,
    syncDto: SyncDto,
    isRetry = false,
  ): Promise<void> {
    const sync = this.removeUnsetSyncFields(new Sync(syncDto));

    if (!Object.keys(sync).length) {
      throw new LogMissingSyncDataException();
    }

    const receivedAt = new Date();
    sync.timestamp = syncDto.timestamp || receivedAt.toISOString();
    const timedChargingSample = !!syncDto.timestamp && sync.charging != null;
    const sample = await this.notifications.capture(
      akey,
      randomUUID(),
      sync,
      receivedAt,
    );
    const age = +receivedAt - +sample.sourceAt;
    const fresh = age <= LOG_OUTDATED_SECONDS_TIMEOUT * 1000;

    while (true) {
      // The original upload may already belong to a finished log.
      if (
        isRetry &&
        timedChargingSample &&
        (await this.logModel.exists({ akey, history: sync }))
      ) {
        return;
      }

      const now = new Date();
      const log = await this.currentLog(akey, now);
      if (!log) {
        continue;
      }

      const historical =
        log.notificationLastLiveAt &&
        (!fresh || sample.sourceAt <= log.notificationLastLiveAt);
      const reportedType =
        historical || sync.charging == null
          ? log.type
          : sync.charging
            ? TYPE.CHARGE
            : TYPE.DRIVE;
      if (log.type !== TYPE.UNKNOWN && log.type !== reportedType) {
        await this.finishSession(log, 'transition', now);
        continue;
      }

      const updated = await this.logModel
        .findOneAndUpdate(
          {
            ...this.versionFilter(log),
            ...(timedChargingSample && { history: { $ne: sync } }),
          },
          {
            $set: {
              ...this.metadata.syncMetadata(log, sync),
              type: reportedType,
              notificationOwnerId: sample.accountId,
            },
            ...(fresh && { $max: { notificationLastLiveAt: sample.sourceAt } }),
            $push: { history: sync, notificationSamples: sample },
            $inc: { __v: 1 },
          },
          { new: true },
        )
        .lean();
      if (updated) {
        try {
          await this.notifications.processAccount(akey);
        } catch {
          // The sample is saved. Failing the upload would make clients resend it.
          this.logger.warn('Sample notifications deferred to recovery');
        }
        this.eventEmitter.emit(LOG_DATA_SYNCED_EVENT, { log: updated, sync });
        return;
      }
      // Nothing matched: either the log changed, or it already has this sample.
      if (
        timedChargingSample &&
        (await this.logModel.exists({ _id: log._id, history: sync }))
      ) {
        return;
      }
    }
  }

  async remove(akey: string, id: string): Promise<void> {
    await this.logModel.deleteOne({
      akey,
      _id: id,
    });

    return Promise.resolve();
  }
}
