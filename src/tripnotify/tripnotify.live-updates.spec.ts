import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'crypto';
import { Model } from 'mongoose';
import { AddressInfo } from 'net';
import { io, Socket } from 'socket.io-client';
import * as request from 'supertest';
import { AccountService } from '../account/account.service';
import { LogsModule } from '../logs/logs.module';
import { PremiumService } from '../premium/premium.service';
import { TripType } from './entitites/trip-type.entity';
import { Trip } from './schemas/trip.schema';
import { TripNotifyModule } from './tripnotify.module';

// Every upload listener gets the same event data, so this runs all of them
// instead of calling the TripNotify handler directly.
describe('TripNotify live updates from uploads', () => {
  let app: INestApplication;
  let accounts: AccountService;
  let trips: Model<Trip>;
  let client: Socket;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot(),
        MongooseModule.forRoot(process.env.DATABASE_URI),
        EventEmitterModule.forRoot(),
        LogsModule,
        TripNotifyModule,
      ],
    })
      .overrideProvider(PremiumService)
      .useValue({
        getExpiryDate: async () => new Date(Date.now() + 86_400_000),
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
        whitelist: true,
      }),
    );
    await app.listen(0, '127.0.0.1');
    accounts = module.get(AccountService, { strict: false });
    trips = module.get(getModelToken(Trip.name), { strict: false });
  });

  afterAll(async () => {
    client?.disconnect();
    // Log event handlers finish their writes after the response is sent.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await app?.close();
  });

  it('delivers every upload to a connected guest', async () => {
    const { akey, token } = await accounts.create({
      akey: accounts.akey(),
      password: 'password',
    });
    const { code } = await trips.create({
      akey,
      code: randomBytes(3).toString('hex'),
      startDate: new Date(Date.now() - 60_000),
      endDate: new Date(Date.now() + 3_600_000),
      locationEnabled: true,
      accessibleAfterEnd: false,
      type: Object.values(TripType)[0],
    });
    const { port } = app.getHttpServer().address() as AddressInfo;
    client = io(`http://127.0.0.1:${port}`, {
      auth: { code },
      autoConnect: false,
      forceNew: true,
      reconnection: false,
      transports: ['websocket'],
    });
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve());
      client.once('connect_error', reject);
      client.connect();
    });

    const uploads = [
      { charging: false, socDisplay: 60 },
      { latitude: 51, longitude: 7 },
      { charging: true, socDisplay: 61 },
    ];
    for (const values of uploads) {
      const upload = { ...values, timestamp: new Date().toISOString() };
      const update = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('No live update arrived')),
          2000,
        );
        client.once(`route-update:${code}`, (payload) => {
          clearTimeout(timer);
          resolve(payload.data);
        });
      });
      // Awaited below; this only keeps a failed request's error readable.
      update.catch(() => undefined);

      await request(app.getHttpServer())
        .post('/logs/' + akey)
        .set('Authorization', akey + ' ' + token)
        .send(upload)
        .expect(204);

      expect(await update).toEqual(upload);
    }
  });
});
