import { ConfigModule } from '@nestjs/config';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import mongoose, { Model } from 'mongoose';
import { LogsModule } from './logs.module';
import { LogsService } from './logs.service';
import { SyncDto } from './dto/sync.dto';
import { LOG_DATA_SYNCED_EVENT } from './entities/log.entity';
import { STATUS } from './entities/status.entity';
import { TYPE } from './entities/type.entity';
import { Log } from './schemas/log.schema';

describe('LogsService', () => {
  let module: TestingModule;
  let service: LogsService;
  let logModel: Model<Log>;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        LogsModule,
        ConfigModule.forRoot(),
        MongooseModule.forRoot(process.env.DATABASE_URI),
        EventEmitterModule.forRoot(),
      ],
    }).compile();

    service = module.get<LogsService>(LogsService);
    logModel = module.get<Model<Log>>(getModelToken(Log.name));
  });

  afterAll(async () => {
    // Log event handlers finish their writes after the upload returns.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await module?.close();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('retrying timestamped charging uploads', () => {
    const minute = 60_000;
    let synchronized: jest.Mock;
    let emitter: EventEmitter2;

    beforeEach(() => {
      synchronized = jest.fn();
      emitter = module.get(EventEmitter2);
      emitter.on(LOG_DATA_SYNCED_EVENT, synchronized);
    });

    afterEach(() => {
      emitter.off(LOG_DATA_SYNCED_EVENT, synchronized);
    });

    function account() {
      return new mongoose.Types.ObjectId().toHexString().slice(-6);
    }

    function sample(charging: boolean, age = 0, socDisplay = 80) {
      return Object.assign(new SyncDto(), {
        timestamp: new Date(Date.now() - age).toISOString(),
        charging,
        socDisplay,
      });
    }

    function sessions(akey: string) {
      return logModel.find({ akey }).sort({ _id: 1 }).lean();
    }

    // Several accounts, because one overlap can finish in order by chance.
    it.each([
      ['a charge is active', TYPE.CHARGE, 1],
      ['no log is active', undefined, 1],
      ['a drive is active', TYPE.DRIVE, 2],
    ])(
      'stores an overlapping retry once when %s',
      async (_, active, logCount) => {
        await Promise.all(
          Array.from({ length: 5 }, async () => {
            const akey = account();
            if (active) {
              await service.syncData(
                akey,
                sample(active === TYPE.CHARGE, minute, 79),
              );
            }
            const charge = sample(true);

            await Promise.all([
              service.syncData(akey, charge),
              service.syncData(akey, charge, true),
            ]);

            const logs = await sessions(akey);
            expect(logs).toHaveLength(logCount);
            expect(
              logs
                .flatMap((log) => log.history)
                .filter((entry) => entry.timestamp === charge.timestamp),
            ).toEqual([charge]);
            expect(
              synchronized.mock.calls.filter(
                ([{ log, sync }]) =>
                  log.akey === akey && sync.timestamp === charge.timestamp,
              ),
            ).toHaveLength(1);
          }),
        );
      },
    );

    it('accepts the original after its retry without storing it again', async () => {
      const akey = account();
      const charge = sample(true);

      await service.syncData(akey, charge, true);
      await service.syncData(akey, charge);

      const [log, ...others] = await sessions(akey);
      expect(others).toHaveLength(0);
      expect(log.history).toEqual([charge]);
      expect(synchronized).toHaveBeenCalledTimes(1);
    });

    it('acknowledges a replay of a finished charge without ending the active log', async () => {
      const akey = account();
      const charge = sample(true, minute);
      const drive = sample(false);
      await service.syncData(akey, charge);
      await service.syncData(akey, drive);
      synchronized.mockClear();

      await service.syncData(akey, charge, true);

      expect(await sessions(akey)).toMatchObject([
        { type: TYPE.CHARGE, status: STATUS.FINISHED, history: [charge] },
        { type: TYPE.DRIVE, status: STATUS.RUNNING, history: [drive] },
      ]);
      expect(synchronized).not.toHaveBeenCalled();
    });

    it('keeps a newer drive active when an old charging sample first arrives', async () => {
      const akey = account();
      const drive = sample(false);
      const charge = sample(true, 60 * minute);
      await service.syncData(akey, drive);

      await service.syncData(akey, charge, true);

      expect(await sessions(akey)).toMatchObject([
        {
          type: TYPE.DRIVE,
          status: STATUS.RUNNING,
          history: [drive, charge],
        },
      ]);
    });
  });
});
