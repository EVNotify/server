import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Model, Types } from 'mongoose';
import { LastSync, LastSyncSchema } from '../schemas/last-sync.schema';
import { Log } from '../schemas/log.schema';
import { Sync } from '../schemas/sync.schema';
import { LastSyncHandler } from './last-sync';

describe('LastSyncHandler', () => {
  let module: TestingModule;
  let model: Model<LastSync>;
  let handler: LastSyncHandler;
  let akey: string;

  const sync = (values: Partial<Sync>) =>
    handler.handleSyncEvent({ log: { akey } as Log, sync: values as Sync });

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot(),
        MongooseModule.forRoot(process.env.DATABASE_URI),
        MongooseModule.forFeature([
          { name: LastSync.name, schema: LastSyncSchema },
        ]),
      ],
    }).compile();
    model = module.get(getModelToken(LastSync.name));
    // The unique index on akey must exist before the uploads compete.
    await model.init();
    handler = new LastSyncHandler(model, new EventEmitter2());
  });

  beforeEach(() => {
    akey = new Types.ObjectId().toHexString().slice(-6);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(() => module?.close());

  it('stores simultaneous first uploads of a new account in one entry', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    await Promise.all([
      sync({ socDisplay: 60 }),
      sync({ latitude: 51, longitude: 7 }),
      sync({ odo: 1000 }),
      sync({ charging: true }),
    ]);

    expect(logged).not.toHaveBeenCalled();
    const entries = await model.find({ akey }).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      socDisplay: 60,
      latitude: 51,
      longitude: 7,
      odo: 1000,
      charging: true,
    });
  });

  it('keeps earlier values and refreshes the update time', async () => {
    await sync({ socDisplay: 60, charging: true });
    const before = await model.findOne({ akey }).lean();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await sync({ socDisplay: 0 });

    const after = await model.findOne({ akey }).lean();
    expect(after).toMatchObject({ socDisplay: 0, charging: true });
    expect(+after.updatedAt).toBeGreaterThan(+before.updatedAt);
  });

  it('leaves the shared event data unchanged for other listeners', async () => {
    // Uploads pass a Sync instance. Mongoose copies plain objects by itself.
    const data = Object.assign(new Sync(), {
      timestamp: new Date().toISOString(),
      socDisplay: 60,
    });
    const original = { ...data };

    await sync(data);

    expect(data).toEqual(original);
  });

  it('logs a database error instead of rejecting', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    // Reject like a real write, so the test fails if the handler stops awaiting.
    jest
      .spyOn(model, 'updateOne')
      .mockRejectedValueOnce(new Error('database unavailable'));

    await expect(sync({ socDisplay: 60 })).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
