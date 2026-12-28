import { Injectable } from '@nestjs/common';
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
  constructor(
    @InjectModel(Log.name) private logModel: Model<Log>,
    @InjectModel(LastSync.name) private lastSyncModel: Model<LastSync>,
    private readonly premiumService: PremiumService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private removeUnsetSyncFields(sync: Sync): Sync {
    for (const field in sync) {
      if (sync[field] == null) {
        delete sync[field];
      }
    }

    return sync;
  }

  private async currentLog(akey: string, syncDto: SyncDto): Promise<Log> {
    const log = await this.logModel.findOne(
      {
        akey,
        status: STATUS.RUNNING,
        updatedAt: {
          $gt: new Date(
            new Date().getTime() - LOG_OUTDATED_SECONDS_TIMEOUT * 1000,
          ),
        },
      },
      null,
      { sort: { startDate: 'desc' } },
    );

    if (!log) {
      return await this.logModel.create({ akey });
    } else {
      if (syncDto.charging != null && log.type == TYPE.UNKNOWN) {
        log.type = syncDto.charging ? TYPE.CHARGE : TYPE.DRIVE;
        await log.save();
      } else if (syncDto.charging && log.type != TYPE.CHARGE || syncDto.charging == false && log.type != TYPE.DRIVE) {
        log.status = STATUS.FINISHED;
        await log.save();
        this.eventEmitter.emit(LOG_FINISHED_EVENT, log);

        return await this.logModel.create({ akey });
      }
    }

    return log;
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
      .sort({startDate: 'desc'});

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

  async findOneWithHistory(akey: string, id: string, type: HISTORY_TYPE = HISTORY_TYPE.ALL): Promise<Sync[]> {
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
            $match: { akey, _id: new Types.ObjectId(id) }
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
                      { $in: [{ $type: '$$entry.latitude' }, ['double', 'int', 'long']] },
                      { $in: [{ $type: '$$entry.longitude' }, ['double', 'int', 'long']] },
                    ],
                  },
                },
              },
            }
          }
        ]);

        history = logWithLocationHistory.map((entry) => entry.history)[0];
        break;
      case HISTORY_TYPE.BATTERY_DATA:
        const logWithBatteryHistory = await this.logModel.aggregate([
          {
            $match: { akey, _id: new Types.ObjectId(id) }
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
                      { $in: [{ $type: '$$entry.socDisplay' }, ['double', 'int', 'long']] },
                      { $in: [{ $type: '$$entry.socBMS' }, ['double', 'int', 'long']] },
                      { $in: [{ $type: '$$entry.dcBatteryPower' }, ['double', 'int', 'long']] },
                    ],
                  },
                },
              },
            }
          }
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
      updateLogDto,
      {
        new: true,
      },
    );

    return Promise.resolve(new LogDto(log));
  }

  async syncData(akey: string, syncDto: SyncDto, isRetry = false): Promise<void> {
    const sync = this.removeUnsetSyncFields(new Sync(syncDto));

    if (!Object.keys(sync).length) {
      throw new LogMissingSyncDataException();
    }

    sync.timestamp = syncDto.timestamp || new Date().toISOString();
    const timedChargingSample = !!syncDto.timestamp && sync.charging != null;

    // The original upload may already belong to a finished log.
    if (
      isRetry && timedChargingSample &&
      (await this.logModel.exists({ akey, history: sync }))
    ) {
      return;
    }

    const log = await this.currentLog(akey, syncDto);

    const result = await this.logModel.updateOne(
      {
        akey,
        _id: log._id,
        ...(timedChargingSample && { history: { $ne: sync } }),
      },
      {
        $push: {
          history: sync,
        },
      },
    );

    if (result.matchedCount) {
      this.eventEmitter.emit(LOG_DATA_SYNCED_EVENT, {
        log,
        sync,
        observedAt: syncDto.timestamp,
      });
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
