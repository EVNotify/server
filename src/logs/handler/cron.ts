import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { LOG_OUTDATED_SECONDS_TIMEOUT } from '../entities/log.entity';
import { STATUS } from '../entities/status.entity';
import { LogsService } from '../logs.service';
import { Log } from '../schemas/log.schema';

@Injectable()
export class CronHandler {
  private readonly logger = new Logger(CronHandler.name);

  constructor(
    @InjectModel(Log.name) private readonly logModel: Model<Log>,
    private readonly logs: LogsService,
  ) {}

  @Cron(CronExpression.EVERY_30_SECONDS)
  async handleCron(now = new Date()) {
    const cutoff = new Date(+now - LOG_OUTDATED_SECONDS_TIMEOUT * 1000);
    for await (const log of this.logModel
      .find({
        status: STATUS.RUNNING,
        updatedAt: { $lte: cutoff },
      })
      .lean()
      .cursor()) {
      try {
        await this.logs.finishSession(log, 'timeout', now);
      } catch {
        this.logger.error('Log finalization failed');
      }
    }
  }
}
