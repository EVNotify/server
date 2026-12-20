import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { randomUUID } from 'crypto';
import { Model } from 'mongoose';
import { Settings } from '../../settings/schemas/settings.schema';
import { SettingsService } from '../../settings/settings.service';
import { EmailStrategy } from '../strategies/email.strategy';
import { PushStrategy } from '../strategies/push.strategy';
import {
  DeliveryContext,
  DeliveryResult,
} from '../strategies/strategy.interface';
import { TelegramStrategy } from '../strategies/telegram.strategy';
import { InstallationsService } from './installations.service';
import {
  Channel,
  DELIVERY_MODEL,
  Delivery,
  INTENT_MODEL,
  Intent,
} from './notification.models';
import {
  DELIVERY_LIFETIME,
  duplicateKey,
  eventEnabled,
  LEASE_TIME,
  optedIn,
  PROVIDER_TIMEOUT,
  pushEnabled,
} from './notification-policy';
import { NotificationStore } from './notification-store';

const RETRY_MINUTES = [1, 5, 15, 60];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;

function destination(
  settings: Settings | null,
  channel: 'email' | 'telegram',
  at: Date,
) {
  const value = settings?.[channel];
  const since = settings?.[channel + 'DestinationSince'];
  if (!value || (since && new Date(since) >= at)) {
    return undefined;
  }
  return { value, key: settings[channel + 'DestinationVersion'] ?? 'legacy' };
}

async function timedDelivery(
  send: (signal: AbortSignal) => Promise<DeliveryResult>,
): Promise<DeliveryResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<DeliveryResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: 'retry', category: 'timeout' });
    }, PROVIDER_TIMEOUT);
  });
  try {
    return await Promise.race([send(controller.signal), timeout]);
  } catch {
    return { status: 'retry', category: 'provider_unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class NotificationWorker {
  private readonly logger = new Logger(NotificationWorker.name);
  private running = false;
  private indexes?: Promise<void>;

  constructor(
    @InjectModel(INTENT_MODEL) private readonly intents: Model<Intent>,
    @InjectModel(DELIVERY_MODEL) private readonly deliveries: Model<Delivery>,
    private readonly store: NotificationStore,
    private readonly settings: SettingsService,
    private readonly installations: InstallationsService,
    private readonly email: EmailStrategy,
    private readonly telegram: TelegramStrategy,
    private readonly push: PushStrategy,
  ) {}

  async ready() {
    this.indexes ??= Promise.all([
      this.store.control('notifications'),
      this.installations.ready(),
      this.deliveries.createIndexes(),
    ])
      .then(() => undefined)
      .catch((error) => {
        this.indexes = undefined;
        throw error;
      });
    await this.indexes;
  }

  @Cron(CronExpression.EVERY_30_SECONDS)
  async run(now = new Date()) {
    if (this.running || process.env.NOTIFICATION_WORKER_ENABLED !== 'true') {
      return;
    }
    this.running = true;
    try {
      await this.ready();
      const oldest = await this.deliveries
        .findOne({ status: 'pending', dueAt: { $lte: now } })
        .sort({ dueAt: 1 })
        .select('dueAt')
        .lean();
      const expiredLeases = await this.deliveries.countDocuments({
        status: 'leased',
        leaseUntil: { $lte: now },
      });
      if (oldest || expiredLeases) {
        this.logger.log({
          overdueDeliveryMs: oldest ? +now - +oldest.dueAt : 0,
          expiredLeases,
        });
      }
      await this.expand(now);
      await this.deliveries.updateMany(
        {
          $or: [
            { status: 'pending' },
            { status: 'leased', leaseUntil: { $lte: now } },
          ],
          expiresAt: { $lte: now },
        },
        {
          $set: { status: 'skipped', failure: 'expired' },
          $unset: { claimId: 1, leaseUntil: 1 },
        },
      );
      await this.deliveries.updateMany(
        {
          status: 'leased',
          leaseUntil: { $lte: now },
          attempts: { $gte: MAX_ATTEMPTS },
        },
        {
          $set: { status: 'failed', failure: 'attempts_exhausted' },
          $unset: { claimId: 1, leaseUntil: 1 },
        },
      );

      const stopClaimingAt = Date.now() + 25_000;
      const attempts = await Promise.allSettled(
        Array.from({ length: 8 }, async () => {
          for (
            let count = 0;
            count < 10 && Date.now() < stopClaimingAt;
            count++
          ) {
            const delivery = await this.claim(new Date());
            if (!delivery) {
              break;
            }
            await this.attempt(delivery);
          }
        }),
      );
      for (const result of attempts) {
        if (result.status === 'rejected') {
          this.logger.error('Notification delivery could not be updated');
        }
      }
    } catch {
      this.logger.error('Notification worker scan failed');
    } finally {
      this.running = false;
    }
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async cleanupInstallations() {
    try {
      await this.installations.removeOrphans();
    } catch {
      this.logger.warn('Push registration cleanup failed');
    }
  }

  async expand(now: Date) {
    const cutoff = new Date(+now - DELIVERY_LIFETIME);
    await this.intents.updateMany(
      { expanded: false, eventAt: { $lte: cutoff } },
      { $set: { expanded: true } },
    );
    const batch = await this.intents
      .find({ expanded: false })
      .sort({ eventAt: 1, _id: 1 })
      .limit(200)
      .lean();
    for (const intent of batch) {
      const [owner, settings] = await Promise.all([
        this.store.owner(intent.akey),
        this.settings.notificationSettings(intent.akey),
      ]);
      if (
        owner?.equals(intent.accountId) &&
        eventEnabled(intent.eventType) &&
        optedIn(settings, intent)
      ) {
        const email = destination(settings, 'email', intent.eventAt);
        const telegram = destination(settings, 'telegram', intent.eventAt);
        if (email) {
          await this.addDelivery(intent, 'email', email.key, now);
        }
        if (telegram) {
          await this.addDelivery(intent, 'telegram', telegram.key, now);
        }
        if (pushEnabled()) {
          const installations = await this.installations.forOccurrence(
            intent.accountId,
            intent.eventAt,
          );
          for (const device of installations) {
            await this.addDelivery(
              intent,
              'push',
              device.installationId + ':' + device.tokenVersion,
              now,
            );
          }
        }
      }
      await this.intents.updateOne(
        { _id: intent._id },
        { $set: { expanded: true } },
      );
    }
  }

  private async addDelivery(
    intent: Intent,
    channel: Channel,
    recipientKey: string,
    now: Date,
  ) {
    try {
      await this.deliveries.updateOne(
        { intentId: intent._id, channel, recipientKey },
        {
          $setOnInsert: {
            status: 'pending',
            dueAt: now,
            expiresAt: new Date(+intent.eventAt + DELIVERY_LIFETIME),
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
    }
  }

  async claim(now: Date): Promise<Delivery | null> {
    return this.deliveries
      .findOneAndUpdate(
        {
          $or: [
            { status: 'pending', dueAt: { $lte: now } },
            { status: 'leased', leaseUntil: { $lte: now } },
          ],
          expiresAt: { $gt: now },
          attempts: { $lt: MAX_ATTEMPTS },
        },
        {
          $set: {
            status: 'leased',
            claimId: randomUUID(),
            leaseUntil: new Date(+now + LEASE_TIME),
          },
          $inc: { attempts: 1 },
        },
        { new: true, sort: { dueAt: 1, _id: 1 } },
      )
      .lean();
  }

  private async attempt(delivery: Delivery) {
    const intent = await this.intents.findById(delivery.intentId).lean();
    if (
      !intent ||
      !eventEnabled(intent.eventType) ||
      +delivery.expiresAt <= Date.now()
    ) {
      await this.complete(delivery, 'skipped', 'unavailable');
      return;
    }
    const [owner, settings] = await Promise.all([
      this.store.owner(intent.akey),
      this.settings.notificationSettings(intent.akey),
    ]);
    if (!owner?.equals(intent.accountId) || !optedIn(settings, intent)) {
      await this.complete(delivery, 'skipped', 'account_or_preference');
      return;
    }

    const context: Omit<DeliveryContext<never>, 'destination'> = {
      intent,
      language: settings?.language,
      deliveryId: delivery._id.toString(),
      expiresAt: delivery.expiresAt,
    };
    let result: DeliveryResult | undefined;
    if (delivery.channel === 'email') {
      const to = destination(settings, 'email', intent.eventAt);
      if (to?.key === delivery.recipientKey && typeof to.value === 'string') {
        const address = to.value;
        result = await timedDelivery((signal) =>
          this.email.send({ ...context, signal, destination: address }),
        );
      }
    } else if (delivery.channel === 'telegram') {
      const to = destination(settings, 'telegram', intent.eventAt);
      if (to?.key === delivery.recipientKey && typeof to.value === 'number') {
        const chat = to.value;
        result = await timedDelivery((signal) =>
          this.telegram.send({ ...context, signal, destination: chat }),
        );
      }
    } else if (pushEnabled()) {
      const installation = await this.installations.forDelivery(
        intent.accountId,
        delivery.recipientKey,
      );
      if (installation && +delivery.expiresAt > Date.now()) {
        result = await timedDelivery((signal) =>
          this.push.send({ ...context, signal, destination: installation }),
        );
      }
    }

    if (!result) {
      await this.complete(delivery, 'skipped', 'destination_unavailable');
    } else if (result.status === 'accepted') {
      await this.complete(delivery, 'sent');
    } else if (
      result.status === 'permanent' ||
      delivery.attempts >= MAX_ATTEMPTS
    ) {
      await this.complete(delivery, 'failed', result.category);
    } else {
      const delay = Math.max(
        RETRY_MINUTES[delivery.attempts - 1] * 60_000,
        result.retryAfterMs ?? 0,
      );
      const dueAt = new Date(Date.now() + delay);
      if (dueAt >= delivery.expiresAt) {
        await this.complete(delivery, 'failed', 'retry_exceeds_lifetime');
      } else {
        await this.complete(delivery, 'pending', result.category, dueAt);
      }
    }
  }

  async complete(
    delivery: Delivery,
    status: Delivery['status'],
    failure?: string,
    dueAt?: Date,
  ) {
    const now = new Date();
    const result = await this.deliveries.updateOne(
      {
        _id: delivery._id,
        status: 'leased',
        claimId: delivery.claimId,
        leaseUntil: { $gt: now },
      },
      {
        $set: { status, failure, dueAt },
        $unset: { claimId: 1, leaseUntil: 1, ...(!failure && { failure: 1 }) },
      },
    );
    if (result.modifiedCount) {
      this.logger.log({
        eventId: delivery.intentId.toString(),
        channel: delivery.channel,
        attempt: delivery.attempts,
        status,
        failure,
      });
    }
    return result.modifiedCount === 1;
  }
}
