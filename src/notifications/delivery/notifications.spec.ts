import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import {
  getConnectionToken,
  getModelToken,
  MongooseModule,
} from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { Connection, Model, Types } from 'mongoose';
import * as request from 'supertest';
import { AccountService } from '../../account/account.service';
import { AccountDto } from '../../account/dto/account.dto';
import { LogsService } from '../../logs/logs.service';
import { SyncDto } from '../../logs/dto/sync.dto';
import { Log } from '../../logs/schemas/log.schema';
import { PremiumSubscriber } from '../../premium/premium.subscriber';
import { SettingsService } from '../../settings/settings.service';
import { NOTIFICATION_EVENT as Event } from '../entities/notification-event.entity';
import { NotificationsModule } from '../notifications.module';
import { EmailStrategy } from '../strategies/email.strategy';
import { PushStrategy } from '../strategies/push.strategy';
import { TelegramStrategy } from '../strategies/telegram.strategy';
import { InstallationsService } from './installations.service';
import { NotificationIntake } from './notification-intake';
import { NotificationStore } from './notification-store';
import { NotificationWorker } from './notification-worker';
import {
  DELIVERY_MODEL,
  Delivery,
  INSTALLATION_MODEL,
  Installation,
  INTENT_MODEL,
  Intent,
} from './notification.models';
import { WeeklyScheduler, weeklyWindow } from './weekly-scheduler';
import { orderedSamples, sessionSummary } from './summaries';
import { TYPE } from '../../logs/entities/type.entity';

describe('notification settings, ingestion and delivery', () => {
  let app: INestApplication;
  let database: Connection;
  let accountService: AccountService;
  let settings: SettingsService;
  let logs: LogsService;
  let logModel: Model<Log>;
  let intents: Model<Intent>;
  let deliveries: Model<Delivery>;
  let installations: Model<Installation>;
  let intake: NotificationIntake;
  let store: NotificationStore;
  let worker: NotificationWorker;
  const provider = () => ({
    send: jest.fn().mockResolvedValue({ status: 'accepted' }),
  });
  const email = provider();
  const telegram = provider();
  const push = provider();
  const environment = { ...process.env };

  function owner(account: AccountDto) {
    return account.akey + ' ' + account.token;
  }

  async function account() {
    return accountService.create({
      akey: accountService.akey(),
      password: 'testing-password',
    });
  }

  function tick() {
    return new Promise((resolve) => setTimeout(resolve, 12));
  }

  async function sync(
    akey: string,
    values: Partial<SyncDto>,
    timestamp = new Date(),
  ) {
    await logs.syncData(akey, {
      ...values,
      timestamp: timestamp.toISOString(),
    } as SyncDto);
  }

  async function crossing(akey: string) {
    await sync(akey, { charging: true, socDisplay: 0, socBMS: 95 });
    await tick();
    await sync(akey, { charging: true, socDisplay: 70 });
  }

  beforeAll(async () => {
    await ConfigModule.forRoot();
    delete process.env.TELEGRAM_BOT_TOKEN;
    const module = await Test.createTestingModule({
      imports: [
        EventEmitterModule.forRoot(),
        MongooseModule.forRoot(process.env.DATABASE_URI, {
          dbName: 'notifications_' + randomUUID(),
        }),
        NotificationsModule,
      ],
    })
      .overrideProvider(PremiumSubscriber)
      .useValue({})
      .overrideProvider(EmailStrategy)
      .useValue(email)
      .overrideProvider(TelegramStrategy)
      .useValue(telegram)
      .overrideProvider(PushStrategy)
      .useValue(push)
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
        whitelist: true,
      }),
    );
    await app.init();
    database = module.get(getConnectionToken());
    accountService = module.get(AccountService);
    settings = module.get(SettingsService);
    logs = module.get(LogsService);
    logModel = module.get(getModelToken(Log.name));
    intents = module.get(getModelToken(INTENT_MODEL));
    deliveries = module.get(getModelToken(DELIVERY_MODEL));
    installations = module.get(getModelToken(INSTALLATION_MODEL));
    intake = module.get(NotificationIntake);
    store = module.get(NotificationStore);
    worker = module.get(NotificationWorker);
    await worker.ready();
    await intake.recover();
  }, 20_000);

  afterAll(async () => {
    if (database) {
      await database.dropDatabase();
    }
    await app?.close();
    process.env = environment;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await Promise.all([
      intents.deleteMany({}),
      deliveries.deleteMany({}),
      installations.deleteMany({}),
    ]);
  });

  it('preserves legacy defaults and applies strict, independent event patches', async () => {
    const first = await account();
    const second = await account();
    const path = '/settings/' + first.akey;
    const http = request(app.getHttpServer());
    await http.get(path).set('Authorization', owner(second)).expect(403);
    const legacy = await http
      .get(path)
      .set('Authorization', owner(first))
      .expect(200);
    expect(legacy.body).toMatchObject({
      logSummary: false,
      notificationEvents: {
        thresholdReached: true,
        logFinished: false,
        qrChargeRequest: false,
      },
    });

    for (const body of [
      { notificationEvents: null },
      { notificationEvents: { unknown: true } },
      { notificationEvents: { chargeAborted: 'false' } },
      { notificationEvents: { qrChargeRequest: true } },
      { notificationEvents: { logFinished: false }, logSummary: true },
    ]) {
      await http
        .patch(path)
        .set('Authorization', owner(first))
        .send(body)
        .expect(400);
    }
    await Promise.all([
      http
        .patch(path)
        .set('Authorization', owner(first))
        .send({ notificationEvents: { chargeAborted: true } })
        .expect(200),
      http
        .patch(path)
        .set('Authorization', owner(first))
        .send({ notificationEvents: { chargingOffline: true } })
        .expect(200),
    ]);
    await http
      .patch(path)
      .set('Authorization', owner(first))
      .send({ logSummary: true })
      .expect(200);
    const selected = await http
      .get(path + '/notificationEvents')
      .set('Authorization', owner(first))
      .expect(200);
    expect(selected.body).toEqual({
      notificationEvents: {
        thresholdReached: true,
        chargeAborted: true,
        chargingOffline: true,
        logFinished: true,
        weeklySummary: false,
        qrChargeRequest: false,
      },
    });
    const firstActivation = (await settings.notificationSettings(first.akey))
      .notificationOptedInAt.logFinished;
    await tick();
    await settings.update(first.akey, {
      notificationEvents: { logFinished: true },
    });
    expect(
      (await settings.notificationSettings(first.akey)).notificationOptedInAt
        .logFinished,
    ).toEqual(firstActivation);
    await settings.update(first.akey, {
      notificationEvents: { logFinished: false },
    });
    expect((await settings.findOne(first.akey)).logSummary).toBe(false);
  });

  it('recovers persisted history and delivers each channel once across concurrent uploads', async () => {
    const user = await account();
    await settings.update(user.akey, {
      email: 'test@example.com',
      telegram: 123,
    });
    await app.get(InstallationsService).put(user.akey, randomUUID(), {
      token: 'mock-device-for-recovery',
      platform: 'android',
      enabled: true,
    });
    await tick();
    await sync(user.akey, { charging: true, socDisplay: 0, socBMS: 80 });
    await tick();

    const failure = jest
      .spyOn(intake, 'processAccount')
      .mockRejectedValueOnce(new Error('interrupted'));
    const at = new Date();
    await sync(user.akey, { charging: true, socDisplay: 70 }, at);
    failure.mockRestore();
    expect(await intents.countDocuments({ akey: user.akey })).toBe(0);
    await Promise.all([
      intake.recover(),
      sync(user.akey, { charging: true, socDisplay: 70 }, at),
    ]);
    expect(
      await intents.countDocuments({
        akey: user.akey,
        eventType: Event.THRESHOLD_REACHED,
      }),
    ).toBe(1);
    expect(await logModel.countDocuments({ akey: user.akey })).toBe(1);
    const second = new NotificationWorker(
      intents,
      deliveries,
      store,
      settings,
      app.get(InstallationsService),
      app.get(EmailStrategy),
      app.get(TelegramStrategy),
      app.get(PushStrategy),
    );
    await Promise.all([worker.run(), second.run()]);
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(telegram.send).toHaveBeenCalledTimes(1);
    expect(push.send).toHaveBeenCalledTimes(1);
    expect(await deliveries.countDocuments({ status: 'sent' })).toBe(3);
  });

  it('retries one provider and rejects a stale worker completion', async () => {
    const user = await account();
    await settings.update(user.akey, {
      email: 'retry@example.com',
      telegram: 456,
    });
    await app.get(InstallationsService).put(user.akey, randomUUID(), {
      token: 'mock-device-for-missing-credentials',
      platform: 'android',
      enabled: true,
    });
    push.send.mockResolvedValueOnce({
      status: 'permanent',
      category: 'configuration',
    });
    await tick();
    await crossing(user.akey);
    telegram.send.mockResolvedValueOnce({
      status: 'retry',
      category: 'rate_limit',
      retryAfterMs: 120_000,
    });
    await worker.run();
    expect(await deliveries.findOne({ channel: 'push' })).toMatchObject({
      status: 'failed',
      failure: 'configuration',
    });
    const retry = await deliveries.findOne({ channel: 'telegram' }).lean();
    expect(retry.status).toBe('pending');
    expect(+retry.dueAt).toBeGreaterThan(Date.now() + 100_000);
    await deliveries.updateOne(
      { _id: retry._id },
      { $set: { dueAt: new Date(0) } },
    );

    const [first, overlapping] = await Promise.all([
      worker.claim(new Date()),
      worker.claim(new Date()),
    ]);
    const expired = first ?? overlapping;
    expect([first, overlapping].filter(Boolean)).toHaveLength(1);
    await deliveries.updateOne(
      { _id: expired._id },
      { $set: { leaseUntil: new Date(0) } },
    );
    const next = await worker.claim(new Date());
    expect(next.claimId).not.toBe(expired.claimId);
    expect(await worker.complete(expired, 'sent')).toBe(false);
    expect(await worker.complete(next, 'sent')).toBe(true);
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('skips replaced recipients before expansion and opt-outs after expansion', async () => {
    const user = await account();
    await settings.update(user.akey, {
      email: 'old@example.com',
      telegram: 789,
    });
    await tick();
    await crossing(user.akey);
    await tick();
    await settings.update(user.akey, { email: 'new@example.com' });
    await worker.expand(new Date());
    expect(await deliveries.countDocuments({ channel: 'email' })).toBe(0);
    expect(await deliveries.countDocuments({ channel: 'telegram' })).toBe(1);
    await settings.update(user.akey, {
      notificationEvents: { thresholdReached: false },
    });
    await worker.run();
    expect(telegram.send).toHaveBeenCalledTimes(0);
    expect(await deliveries.countDocuments({ status: 'skipped' })).toBe(1);
  });

  it('detects an outage once and separately detects a confirmed stop with zero SOC', async () => {
    const user = await account();
    await settings.update(user.akey, {
      notificationEvents: {
        chargeAborted: true,
        chargingOffline: true,
        logFinished: true,
      },
    });
    await tick();
    const at = new Date();
    await sync(user.akey, { charging: true, socDisplay: 20 }, at);
    await sync(
      user.akey,
      { charging: false, socDisplay: 6 },
      new Date(+at - 60_000),
    );
    const after = new Date(+at + 300_100);
    await Promise.all([intake.checkOffline(after), intake.checkOffline(after)]);
    expect(
      await intents.countDocuments({
        akey: user.akey,
        eventType: Event.CHARGING_OFFLINE,
      }),
    ).toBe(1);
    expect(
      await intents.countDocuments({
        akey: user.akey,
        eventType: Event.CHARGE_ABORTED,
      }),
    ).toBe(0);
    await tick();
    await sync(user.akey, { charging: false, socDisplay: 0, socBMS: 90 });
    const abort = await intents.findOne({
      akey: user.akey,
      eventType: Event.CHARGE_ABORTED,
    });
    expect(abort.values).toEqual({ soc: 0, target: 70 });
    expect((await logModel.findById(abort.logId)).endDate).toBeInstanceOf(Date);
  });

  it('isolates push registrations, rotates tokens, and skips old push work', async () => {
    const first = await account();
    const second = await account();
    const id = randomUUID();
    const path = (user: AccountDto) =>
      '/notifications/' + user.akey + '/installations/' + id;
    const http = request(app.getHttpServer());
    const body = {
      token: 'mock-device-one',
      platform: 'android',
      enabled: true,
    };
    await http.put(path(first)).send(body).expect(401);
    await http
      .put(path(first))
      .set('Authorization', owner(second))
      .send(body)
      .expect(403);
    await http
      .put(path(first))
      .set('Authorization', owner(first))
      .send({ ...body, enabled: 'true' })
      .expect(400);
    const registered = await http
      .put(path(first))
      .set('Authorization', owner(first))
      .send(body)
      .expect(200);
    expect(registered.body).toEqual({
      installationId: id,
      platform: 'android',
      enabled: true,
    });
    const registration = await installations
      .findOne({ installationId: id })
      .lean();
    await http
      .put(path(first))
      .set('Authorization', owner(first))
      .send(body)
      .expect(200);
    expect(
      (await installations.findOne({ installationId: id })).tokenVersion,
    ).toBe(registration.tokenVersion);
    await http
      .put(path(second))
      .set('Authorization', owner(second))
      .send(body)
      .expect(409);
    await http
      .delete(path(second))
      .set('Authorization', owner(second))
      .expect(204);
    await tick();
    await crossing(first.akey);
    await worker.expand(new Date());
    await http
      .put(path(first))
      .set('Authorization', owner(first))
      .send({ ...body, token: 'rotated' })
      .expect(200);
    const service = app.get(InstallationsService);
    await service.invalidate(registration);
    expect(
      (await installations.findOne({ installationId: id })).invalidatedAt,
    ).toBeNull();
    await worker.run();
    expect(push.send).toHaveBeenCalledTimes(0);
    expect(
      await deliveries.countDocuments({ status: 'skipped', channel: 'push' }),
    ).toBe(1);
    await http
      .delete(path(first))
      .set('Authorization', owner(first))
      .expect(204);
    await http
      .delete(path(first))
      .set('Authorization', owner(first))
      .expect(204);
    expect(await installations.countDocuments()).toBe(0);
  });

  it('queues one weekly report for eligible accounts and ignores empty weeks', async () => {
    const user = await account();
    const empty = await account();
    await Promise.all(
      [user, empty].map((candidate) =>
        settings.update(candidate.akey, {
          notificationEvents: { weeklySummary: true },
        }),
      ),
    );
    const monday = new Date();
    monday.setUTCHours(9, 0, 0, 0);
    monday.setUTCDate(monday.getUTCDate() + ((8 - monday.getUTCDay()) % 7) + 7);
    const window = weeklyWindow(monday);
    const start = new Date(+window.start - 60_000);
    const end = new Date(+window.start + 60_000);
    await logModel.create({
      akey: user.akey,
      type: TYPE.DRIVE,
      status: 'finished',
      startDate: start,
      endDate: end,
      history: [
        { timestamp: start.toISOString(), odo: 0 },
        { timestamp: end.toISOString(), odo: 3 },
      ],
    });
    const first = app.get(WeeklyScheduler);
    const second = new WeeklyScheduler(
      logModel,
      database.model('Settings'),
      store,
    );
    await Promise.all([first.run(monday), second.run(monday)]);
    const reports = await intents
      .find({ eventType: Event.WEEKLY_SUMMARY })
      .lean();
    expect(reports).toHaveLength(1);
    expect(reports[0].akey).toBe(user.akey);
    expect(reports[0].values).toMatchObject({
      chargeCount: 0,
      driveCount: 1,
      distanceKm: 3,
    });
    expect(reports[0].values).not.toHaveProperty('dischargedKwh');
  });

  it('keeps new device registrations from receiving previously queued events', async () => {
    const user = await account();
    const service = app.get(InstallationsService);
    await crossing(user.akey);
    await tick();
    await service.put(user.akey, randomUUID(), {
      token: 'new-device',
      platform: 'ios',
      enabled: true,
    });
    await worker.expand(new Date());
    expect(await deliveries.countDocuments({ channel: 'push' })).toBe(0);
  });

  it('keeps the existing email unsubscribe contract and skips queued email after unlinking', async () => {
    const user = await account();
    await settings.update(user.akey, { email: 'unsubscribe@example.com' });
    await tick();
    await crossing(user.akey);
    await worker.expand(new Date());
    const http = request(app.getHttpServer());
    const url = '/notifications/' + user.akey + '/email/unsubscribe';
    await http.get(url).query({ token: 'wrong-token' }).expect(204);
    expect((await settings.notificationSettings(user.akey)).email).toBe(
      'unsubscribe@example.com',
    );
    await http.get(url).query({ token: user.token }).expect(204);
    expect((await settings.notificationSettings(user.akey)).email).toBeNull();
    await worker.run();
    expect(email.send).toHaveBeenCalledTimes(0);
    expect(await deliveries.countDocuments({ status: 'skipped' })).toBe(1);
  });

  it('accepts its own settings response without opting into summaries', async () => {
    const user = await account();
    const path = '/settings/' + user.akey;
    const http = request(app.getHttpServer());
    const get = (url: string) =>
      http.get(url).set('Authorization', owner(user)).expect(200);
    const patch = (body: object) =>
      http.patch(path).set('Authorization', owner(user)).send(body);
    // Documents created before event preferences store this default.
    await database
      .model('Settings')
      .updateOne({ akey: user.akey }, { logSummary: true }, { upsert: true });

    const { body } = await get(path);
    const echoed = await patch(body).expect(200);
    expect(echoed.body).toEqual(body);
    const legacy = await patch({ logSummary: body.logSummary }).expect(200);
    expect(legacy.body.notificationEvents.logFinished).toBe(false);

    await patch({ logSummary: true }).expect(200);
    expect((await get(path + '/logSummary')).body).toEqual({
      logSummary: true,
    });
  });

  it('keeps accepting uploads after an older server finished the active session', async () => {
    const user = await account();
    await sync(user.akey, { charging: true, socDisplay: 20 });
    const finished = await logModel.findOne({ akey: user.akey });
    // Older servers do not know notificationActive and leave it set.
    await logModel.updateOne(
      { _id: finished._id },
      { $set: { status: 'finished' } },
    );
    const lookups = jest.spyOn(logModel, 'findOne');
    lookups.mockImplementation((...args) => {
      if (lookups.mock.calls.length > 50) {
        throw new Error('upload is looping');
      }
      return Model.findOne.apply(logModel, args);
    });
    try {
      await tick();
      await sync(user.akey, { charging: true, socDisplay: 21 });
    } finally {
      lookups.mockRestore();
    }
    const sessions = await logModel
      .find({ akey: user.akey })
      .select('+notificationActive')
      .sort({ startDate: 1 })
      .lean();
    expect(
      sessions.map((log) => [
        log.status,
        log.notificationActive,
        log.history.length,
      ]),
    ).toEqual([
      ['finished', undefined, 1],
      ['running', true, 1],
    ]);
  });

  it('saves samples and finishes sessions when notification work fails', async () => {
    const user = await account();
    await settings.update(user.akey, {
      notificationEvents: { logFinished: true },
    });
    await tick();
    await sync(user.akey, { charging: true, socDisplay: 20 });
    await tick();
    const failures = [
      jest.spyOn(intake, 'finished').mockRejectedValueOnce(new Error('down')),
      jest
        .spyOn(intake, 'processAccount')
        .mockRejectedValueOnce(new Error('down')),
    ];
    await sync(user.akey, { charging: false, socDisplay: 21 });
    failures.forEach((failure) => failure.mockRestore());
    const sessions = await logModel
      .find({ akey: user.akey })
      .sort({ startDate: 1 })
      .lean();
    expect(sessions.map((log) => [log.type, log.history.length])).toEqual([
      [TYPE.CHARGE, 1],
      [TYPE.DRIVE, 1],
    ]);
    const query = { akey: user.akey, eventType: Event.LOG_FINISHED };
    expect(await intents.countDocuments(query)).toBe(0);
    await intake.recover();
    expect(await intents.countDocuments(query)).toBe(1);
    expect(
      await logModel.countDocuments({
        akey: user.akey,
        'notificationSamples.0': { $exists: true },
      }),
    ).toBe(0);
  });

  it('scans only sessions with pending notification work', async () => {
    const user = await account();
    await logModel.insertMany(
      Array.from({ length: 200 }, () => ({
        akey: user.akey,
        status: 'finished',
        type: TYPE.DRIVE,
      })),
    );
    await logModel.create({
      akey: user.akey,
      status: 'finished',
      notificationFinishedPending: true,
    });
    const find = jest.spyOn(logModel, 'find');
    await intake.recover();
    const [filter] = find.mock.calls[0] as unknown as [object];
    find.mockRestore();
    await logModel.create({
      akey: user.akey,
      status: 'finished',
      notificationFinishedPending: true,
    });
    const plan = (await logModel
      .find(filter)
      .lean()
      .explain('executionStats')) as unknown as {
      executionStats: { nReturned: number; totalDocsExamined: number };
    };
    expect(plan.executionStats.nReturned).toBe(1);
    expect(plan.executionStats.totalDocsExamined).toBeLessThanOrEqual(2);
    await intake.recover();
  });

  it('alerts once on the next live sample after a late target crossing', async () => {
    const user = await account();
    const query = { akey: user.akey, eventType: Event.THRESHOLD_REACHED };
    // Earlier than this suite's activation cutoff would count as historical.
    await database
      .collection('notificationcontrols')
      .updateOne(
        { _id: 'notifications' as never },
        { $set: { activatedAt: new Date(Date.now() - 60 * 60_000) } },
      );
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await sync(user.akey, { charging: true, socDisplay: 60 }, ago(12));
    await sync(user.akey, { charging: true, socDisplay: 72 }, ago(6));
    expect(await intents.countDocuments(query)).toBe(0);
    await sync(user.akey, { charging: true, socDisplay: 73 });
    await tick();
    await sync(user.akey, { charging: true, socDisplay: 74 });
    const alerts = await intents.find(query).lean();
    expect(alerts.map((alert) => alert.values)).toEqual([{ soc: 73 }]);
  });

  it('does not replay a target reached while alerts were disabled', async () => {
    const user = await account();
    await settings.update(user.akey, {
      notificationEvents: { thresholdReached: false },
    });
    await crossing(user.akey);
    await tick();
    await settings.update(user.akey, {
      notificationEvents: { thresholdReached: true },
    });
    await tick();
    await sync(user.akey, { charging: true, socDisplay: 71 });
    expect(await intents.countDocuments({ akey: user.akey })).toBe(0);
  });

  it('sends live alerts when the device clock runs ahead', async () => {
    const user = await account();
    const ahead = () => new Date(Date.now() + 10 * 60_000);
    await sync(user.akey, { charging: true, socDisplay: 60 }, ahead());
    await tick();
    await sync(user.akey, { charging: true, socDisplay: 72 }, ahead());
    const alerts = await intents.find({ akey: user.akey }).lean();
    expect(alerts.map((alert) => alert.eventType)).toEqual([
      Event.THRESHOLD_REACHED,
    ]);
    expect(+alerts[0].eventAt).toBeLessThanOrEqual(Date.now());
  });

  it('does not recover occurrences before deployment activation', async () => {
    const user = await account();
    const control = await store.control('notifications');
    expect(
      await store.accept(user.akey, new Types.ObjectId(), {
        eventType: Event.THRESHOLD_REACHED,
        occurrenceKey: 'old',
        eventAt: new Date(+control.activatedAt - 1),
      }),
    ).toBe(false);
    expect(await intents.countDocuments({ akey: user.akey })).toBe(0);
  });
});

describe('summary calculations', () => {
  it('uses the Monday UTC reporting window and limits catch-up to 24 hours', () => {
    const before = new Date('2026-03-30T08:59:59Z');
    expect(weeklyWindow(before)).toBeUndefined();
    const at = new Date('2026-03-30T09:00:00Z');
    expect(weeklyWindow(at)).toEqual({
      start: new Date('2026-03-23T00:00:00Z'),
      end: new Date('2026-03-30T00:00:00Z'),
      scheduledAt: at,
    });
    expect(weeklyWindow(new Date('2026-03-31T08:59:59Z'))).toBeDefined();
    expect(weeklyWindow(new Date('2026-03-31T09:00:00Z'))).toBeUndefined();
  });

  it('preserves zero measurements and omits reset energy counters', () => {
    const history = orderedSamples([
      {
        timestamp: '2026-03-30T00:10:00Z',
        socDisplay: 0,
        cec: 1,
        ced: 0,
        odo: 0,
      },
      {
        timestamp: '2026-03-30T00:00:00Z',
        socDisplay: 0,
        socBMS: 10,
        cec: 10,
        ced: 0,
        odo: 0,
      },
    ] as never);
    const result = sessionSummary({
      type: TYPE.DRIVE,
      startDate: new Date(history[0].timestamp),
      endDate: new Date(history[1].timestamp),
      history,
      notificationFinishReason: 'timeout',
    } as Log);
    expect(result).toMatchObject({
      startSoc: 0,
      endSoc: 0,
      distanceKm: 0,
      dischargedKwh: 0,
      durationMinutes: 10,
      finishReason: 'timeout',
    });
    expect(result).not.toHaveProperty('chargedKwh');
  });
});
