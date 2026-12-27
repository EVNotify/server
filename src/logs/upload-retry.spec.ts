import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Model } from 'mongoose';
import * as request from 'supertest';
import { AccountService } from '../account/account.service';
import { PremiumService } from '../premium/premium.service';
import { STATUS } from './entities/status.entity';
import { TYPE } from './entities/type.entity';
import { LogsModule } from './logs.module';
import { Log } from './schemas/log.schema';

describe('Charging upload retry header (HTTP)', () => {
  let app: INestApplication;
  let accounts: AccountService;
  let logModel: Model<Log>;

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
});
