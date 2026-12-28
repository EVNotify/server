import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Model } from 'mongoose';
import * as request from 'supertest';
import { AccountService } from '../account/account.service';
import { PremiumService } from '../premium/premium.service';
import { SyncDto } from './dto/sync.dto';
import { STATUS } from './entities/status.entity';
import { TYPE } from './entities/type.entity';
import { LastSyncHandler } from './handler/last-sync';
import { LogsModule } from './logs.module';
import { Log } from './schemas/log.schema';

describe('Charging uploads (HTTP)', () => {
  let app: INestApplication;
  let accounts: AccountService;
  let logModel: Model<Log>;
  let lastSyncHandler: LastSyncHandler;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        LogsModule,
        ConfigModule.forRoot(),
        MongooseModule.forRoot(process.env.DATABASE_URI),
        EventEmitterModule.forRoot(),
      ],
    })
      .overrideProvider(PremiumService)
      .useValue({ getExpiryDate: jest.fn() })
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
    accounts = module.get(AccountService);
    logModel = module.get(getModelToken(Log.name));
    lastSyncHandler = module.get(LastSyncHandler);
  });

  afterAll(async () => {
    // Log event handlers finish their writes after the response is sent.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await app?.close();
  });

  // Only the header tells a replay of a finished charge from a new sample.
  it.each([
    ['keeps the active drive with the retry header', '1', STATUS.RUNNING, 2],
    ['starts a new log without the header', undefined, STATUS.FINISHED, 3],
    ['ignores other header values', '0', STATUS.FINISHED, 3],
  ])('%s', async (_, header, driveStatus, logCount) => {
    const { akey, token } = await accounts.create({
      akey: accounts.akey(),
      password: 'password',
    });
    const sample = {
      timestamp: new Date().toISOString(),
      charging: true,
      socDisplay: 80,
    };
    const charge = await logModel.create({
      akey,
      type: TYPE.CHARGE,
      status: STATUS.FINISHED,
    });
    await logModel.updateOne(
      { _id: charge._id },
      { $push: { history: sample } },
    );
    const drive = await logModel.create({ akey, type: TYPE.DRIVE });

    await request(app.getHttpServer())
      .post('/logs/' + akey)
      .set('Authorization', akey + ' ' + token)
      .set(header ? { 'X-EVNotify-Sync-Retry': header } : {})
      // The app sends its battery level too, which can change between attempts.
      .send({ ...sample, deviceBatteryChargeLevel: 50 })
      .expect(204);

    expect((await logModel.findById(drive._id)).status).toBe(driveStatus);
    expect(await logModel.countDocuments({ akey })).toBe(logCount);
  });

  it('keeps the charging observation independent of other uploads', async () => {
    const { akey, token } = await accounts.create({
      akey: accounts.akey(),
      password: 'password',
    });
    const path = `/logs/${akey}`;
    const authorization = `${akey} ${token}`;
    const lastSyncWrites = jest.spyOn(lastSyncHandler, 'handleSyncEvent');

    async function upload(data: Partial<SyncDto>) {
      lastSyncWrites.mockClear();
      await request(app.getHttpServer())
        .post(path)
        .set('Authorization', authorization)
        .send(data)
        .expect(204);
      expect(lastSyncWrites).toHaveBeenCalledTimes(1);
      await lastSyncWrites.mock.results[0].value;
      const { body } = await request(app.getHttpServer())
        .get(`${path}/last-sync`)
        .set('Authorization', authorization)
        .expect(200);
      return body;
    }

    try {
      const legacy = await upload({ charging: true, socDisplay: 58 });
      expect(legacy).toMatchObject({ charging: true, socDisplay: 58 });
      expect(legacy).not.toHaveProperty('chargingSnapshot');

      const now = Date.now();
      const firstAt = new Date(now - 20_000).toISOString();
      const nextAt = new Date(now - 10_000).toISOString();
      const first = await upload({
        timestamp: firstAt,
        charging: true,
        socDisplay: 60,
        dcBatteryPower: -25,
      });
      expect(first.chargingSnapshot).toEqual({
        observedAt: firstAt,
        charging: true,
        socDisplay: 60,
        dcBatteryPower: -25,
      });

      const location = await upload({ latitude: 51, longitude: 7 });
      expect(location).toMatchObject({ latitude: 51, longitude: 7 });
      expect(Date.parse(location.updatedAt)).toBeGreaterThan(
        Date.parse(first.updatedAt),
      );
      expect(location.chargingSnapshot).toEqual(first.chargingSnapshot);

      const partial = await upload({
        timestamp: nextAt,
        charging: true,
        socDisplay: 61,
      });
      expect(partial.dcBatteryPower).toBe(-25);
      expect(partial.chargingSnapshot).toEqual({
        observedAt: nextAt,
        charging: true,
        socDisplay: 61,
        dcBatteryPower: null,
      });

      const delayed = await upload({
        timestamp: new Date(now - 30_000).toISOString(),
        charging: true,
        dcBatteryPower: -40,
      });
      expect(delayed.chargingSnapshot).toEqual(partial.chargingSnapshot);

      const future = await upload({
        timestamp: new Date(now + 3_600_000).toISOString(),
        charging: true,
        dcBatteryPower: -50,
      });
      expect(future.chargingSnapshot).toEqual(partial.chargingSnapshot);
    } finally {
      lastSyncWrites.mockRestore();
    }
  });
});
