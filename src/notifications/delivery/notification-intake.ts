import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model, Types } from 'mongoose';
import { LOG_OUTDATED_SECONDS_TIMEOUT } from '../../logs/entities/log.entity';
import { STATUS } from '../../logs/entities/status.entity';
import { TYPE } from '../../logs/entities/type.entity';
import { Log } from '../../logs/schemas/log.schema';
import { Sync } from '../../logs/schemas/sync.schema';
import { SOC_THRESHOLD_DEFAULT } from '../../settings/entities/setting.entity';
import { SettingsService } from '../../settings/settings.service';
import { NOTIFICATION_EVENT as Event } from '../entities/notification-event.entity';
import {
  NotificationState,
  Occurrence,
  STATE_MODEL,
} from './notification.models';
import {
  duplicateKey,
  eventEnabled,
  finiteSoc,
  sampleSoc,
} from './notification-policy';
import { NotificationStore } from './notification-store';
import { orderedSamples, sessionSummary } from './summaries';

const STALE_MS = LOG_OUTDATED_SECONDS_TIMEOUT * 1000;

export interface NotificationSample {
  id: string;
  sourceAt?: Date;
  receivedAt: Date;
  threshold?: number;
  soc?: number;
  charging?: boolean;
  accountId?: Types.ObjectId;
}

@Injectable()
export class NotificationIntake implements OnApplicationBootstrap {
  private readonly logger = new Logger(NotificationIntake.name);
  private stateIndexes?: Promise<void>;
  private recovering = false;

  constructor(
    @InjectModel(Log.name) private readonly logs: Model<Log>,
    @InjectModel(STATE_MODEL) private readonly states: Model<NotificationState>,
    private readonly store: NotificationStore,
    private readonly settings: SettingsService,
  ) {}

  async onApplicationBootstrap() {
    await this.store.control('notifications');
    await this.recover();
  }

  async capture(
    akey: string,
    id: string,
    sync: Sync,
    receivedAt: Date,
  ): Promise<NotificationSample> {
    const [settings, accountId] = await Promise.all([
      this.settings.notificationSettings(akey),
      this.store.owner(akey),
    ]);
    const configured = settings?.socThreshold;
    const sourceAt = new Date(sync.timestamp);
    return {
      id,
      accountId,
      sourceAt: Number.isFinite(+sourceAt) ? sourceAt : undefined,
      receivedAt,
      threshold:
        configured === undefined
          ? SOC_THRESHOLD_DEFAULT
          : finiteSoc(configured) && configured >= 10
            ? configured
            : undefined,
      soc: sampleSoc(sync),
      charging: typeof sync.charging === 'boolean' ? sync.charging : undefined,
    };
  }

  async processAccount(akey: string): Promise<void> {
    const logs = await this.logs
      .find({
        akey,
        'notificationSamples.0': { $exists: true },
      })
      .select('+notificationSamples')
      .lean();
    const entries = logs
      .flatMap((log) =>
        (log.notificationSamples ?? []).map((sample) => ({ log, sample })),
      )
      .sort(
        (left, right) => +left.sample.receivedAt - +right.sample.receivedAt,
      );
    for (const { log, sample } of entries) {
      await this.processSample(log, sample);
    }
  }

  private async processSample(
    log: Log,
    sample: NotificationSample,
  ): Promise<void> {
    if (sample.accountId && sample.sourceAt) {
      const age = +sample.receivedAt - +sample.sourceAt;
      if (Number.isFinite(age) && age >= -30_000 && age <= STALE_MS) {
        if (await this.liveTelemetry(log, sample)) {
          await this.threshold(log, sample);
        }
      }
    }
    await this.logs.updateOne(
      { _id: log._id },
      { $pull: { notificationSamples: { id: sample.id } } },
      { timestamps: false },
    );
  }

  private async threshold(log: Log, sample: NotificationSample) {
    if (
      log.type !== TYPE.CHARGE ||
      !finiteSoc(sample.soc) ||
      !finiteSoc(sample.threshold) ||
      sample.soc < sample.threshold
    ) {
      return;
    }
    const before = orderedSamples(log.history)
      .filter((entry) => +new Date(entry.timestamp) < +sample.sourceAt)
      .map(sampleSoc)
      .filter((value) => value !== undefined);
    if (
      !before.length ||
      before[0] >= sample.threshold ||
      before[before.length - 1] >= sample.threshold
    ) {
      return;
    }
    const logId = log._id.toString();
    if (log.thresholdReached) {
      return;
    }
    const accepted = await this.store.accept(log.akey, sample.accountId, {
      eventType: Event.THRESHOLD_REACHED,
      occurrenceKey: logId,
      eventAt: new Date(Math.min(+sample.sourceAt, +sample.receivedAt)),
      logId,
      values: { soc: sample.soc },
    });
    if (accepted) {
      await this.logs.updateOne(
        { _id: log._id, thresholdReached: null },
        { $set: { thresholdReached: sample.receivedAt } },
        { timestamps: false },
      );
    }
  }

  private async liveTelemetry(log: Log, sample: NotificationSample) {
    this.stateIndexes ??= this.states
      .createIndexes()
      .then(() => undefined)
      .catch((error) => {
        this.stateIndexes = undefined;
        throw error;
      });
    await this.stateIndexes;
    const owner = { accountId: sample.accountId };
    try {
      await this.states.updateOne(
        owner,
        {
          $setOnInsert: { akey: log.akey, version: 0 },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
    }

    while (true) {
      const state = await this.states.findOne(owner).lean();
      if (state.sourceAt && state.sourceAt >= sample.sourceAt) {
        await this.flushState(owner.accountId);
        return state.sampleKey === sample.id;
      }
      const charging = sample.charging ?? state.charging;
      const activeLog =
        sample.charging === true ? log._id.toString() : state.logId;
      const set = {
        sourceAt: sample.sourceAt,
        receivedAt: sample.receivedAt,
        sampleKey: sample.id,
        charging,
        soc: sample.soc ?? state.soc,
        logId: activeLog,
        offlineDueAt: charging
          ? new Date(+sample.receivedAt + STALE_MS)
          : undefined,
      };
      const update = {
        $set: set,
        $inc: { version: 1 },
        ...(!charging && { $unset: { offlineDueAt: 1 } }),
      };
      const pending: Occurrence[] = [];
      if (
        eventEnabled(Event.CHARGING_OFFLINE) &&
        state.offlineDueAt &&
        state.offlineDueAt <= sample.receivedAt
      ) {
        pending.push(this.offlineOccurrence(state));
      }
      if (
        eventEnabled(Event.CHARGE_ABORTED) &&
        state.charging &&
        sample.charging === false &&
        state.logId &&
        finiteSoc(sample.soc) &&
        finiteSoc(sample.threshold) &&
        sample.soc < sample.threshold
      ) {
        pending.push({
          eventType: Event.CHARGE_ABORTED,
          occurrenceKey: state.logId,
          logId: state.logId,
          eventAt: new Date(Math.min(+sample.sourceAt, +sample.receivedAt)),
          values: { soc: sample.soc, target: sample.threshold },
        });
      }
      if (pending.length) {
        Object.assign(update, { $push: { pending: { $each: pending } } });
      }
      const result = await this.states.updateOne(
        { ...owner, version: state.version },
        update,
      );
      if (result.modifiedCount) {
        break;
      }
    }
    await this.flushState(owner.accountId);
    return true;
  }

  private async flushState(accountId: Types.ObjectId) {
    const state = await this.states.findOne({ accountId }).lean();
    for (const occurrence of state?.pending ?? []) {
      await this.store.accept(state.akey, state.accountId, occurrence);
      await this.states.updateOne(
        { accountId },
        {
          $pull: {
            pending: {
              eventType: occurrence.eventType,
              occurrenceKey: occurrence.occurrenceKey,
            },
          },
        },
      );
    }
  }

  private offlineOccurrence(state: NotificationState): Occurrence {
    return {
      eventType: Event.CHARGING_OFFLINE,
      occurrenceKey: state.sampleKey,
      eventAt: state.offlineDueAt,
      logId: state.logId,
    };
  }

  @Cron(CronExpression.EVERY_30_SECONDS)
  async checkOffline(now = new Date()) {
    if (!eventEnabled(Event.CHARGING_OFFLINE)) {
      return;
    }
    try {
      for await (const state of this.states
        .find({ offlineDueAt: { $lte: now } })
        .lean()
        .cursor()) {
        const occurrence = this.offlineOccurrence(state);
        const written = await this.states.updateOne(
          {
            _id: state._id,
            version: state.version,
            offlineDueAt: state.offlineDueAt,
          },
          {
            $unset: { offlineDueAt: 1 },
            $inc: { version: 1 },
            $push: { pending: occurrence },
          },
        );
        if (written.modifiedCount) {
          await this.flushState(state.accountId);
        }
      }
    } catch {
      this.logger.error('Charging offline scan failed');
    }
  }

  async finished(log: Log) {
    if (eventEnabled(Event.LOG_FINISHED) && log.endDate) {
      const owner = log.notificationOwnerId;
      const history = orderedSamples(log.history);
      const latest = history[history.length - 1];
      if (owner && latest) {
        const values = sessionSummary(log);
        if (values) {
          await this.store.accept(log.akey, owner, {
            eventType: Event.LOG_FINISHED,
            occurrenceKey: log._id.toString(),
            eventAt: log.endDate,
            eligibleAt: log.notificationLastLiveAt
              ? undefined
              : new Date(Math.min(+log.endDate, +new Date(latest.timestamp))),
            logId: log._id.toString(),
            values,
          });
        }
      }
    }
    await this.logs.updateOne(
      { _id: log._id },
      { $unset: { notificationFinishedPending: 1 } },
      { timestamps: false },
    );
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async recover(now = new Date()) {
    if (this.recovering) {
      return;
    }
    this.recovering = true;
    try {
      const control = await this.store.control('notifications');
      const since = new Date(
        Math.max(
          +control.activatedAt,
          +(control.checkpointAt ?? control.activatedAt) - 5 * 60_000,
        ),
      );
      const dirtyLogs = this.logs
        .find({
          $or: [
            { 'notificationSamples.0': { $exists: true } },
            { notificationFinishedPending: true },
            { notificationActivityAt: { $gte: since, $lte: now } },
          ],
        })
        .sort({ notificationActivityAt: 1 })
        .select('+notificationSamples +notificationFinishedPending')
        .lean();
      const processedAccounts = new Set<string>();
      for await (const log of dirtyLogs.cursor()) {
        try {
          if (
            log.notificationSamples?.length &&
            !processedAccounts.has(log.akey)
          ) {
            await this.processAccount(log.akey);
            processedAccounts.add(log.akey);
          }
          if (
            log.notificationFinishedPending &&
            log.status === STATUS.FINISHED
          ) {
            await this.finished(log);
          }
        } catch {
          this.logger.warn('Notification recovery could not process a session');
        }
      }
      for await (const state of this.states
        .find({ 'pending.eventAt': { $exists: true } })
        .select('accountId')
        .lean()
        .cursor()) {
        await this.flushState(state.accountId);
      }
      await this.store.checkpoint(now);
    } catch {
      this.logger.error('Notification recovery scan failed');
    } finally {
      this.recovering = false;
    }
  }
}
