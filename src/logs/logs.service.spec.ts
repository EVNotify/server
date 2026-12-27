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
  let service: LogsService;
  let logModel: Model<Log>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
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
    await mongoose.disconnect();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('retrying timestamped charging uploads', () => {
    let akey: string;
    let synchronized: jest.Mock;

    beforeEach(() => {
      akey = new mongoose.Types.ObjectId().toHexString().slice(-6);
      synchronized = jest.fn();
      const emitter = new EventEmitter2();
      emitter.on(LOG_DATA_SYNCED_EVENT, synchronized);
      service = new LogsService(logModel, null, null, emitter);
    });

    it('stores the sample and emits the event once when the retry overlaps the original', async () => {
      const log = await logModel.create({ akey, type: TYPE.CHARGE });
      const sample = Object.assign(new SyncDto(), {
        timestamp: new Date().toISOString(),
        charging: true,
        socDisplay: 80,
      });

      await Promise.all([
        service.syncData(akey, sample),
        service.syncData(akey, sample, true),
      ]);

      const stored = await logModel.findById(log._id).lean();
      expect(stored.history).toEqual([sample]);
      expect(synchronized).toHaveBeenCalledTimes(1);
    });

    it('acknowledges a replay of a finished charge without ending the active log', async () => {
      const finished = await logModel.create({
        akey,
        type: TYPE.CHARGE,
        status: STATUS.FINISHED,
      });
      const sample = Object.assign(new SyncDto(), {
        timestamp: new Date().toISOString(),
        charging: true,
        socDisplay: 80,
      });
      await logModel.updateOne(
        { _id: finished._id },
        { $push: { history: sample } },
      );
      const active = await logModel.create({ akey, type: TYPE.DRIVE });

      await service.syncData(akey, sample, true);

      expect(await logModel.countDocuments({ akey })).toBe(2);
      const current = await logModel.findOne({ akey, status: STATUS.RUNNING });
      expect(current._id).toEqual(active._id);
      expect(synchronized).not.toHaveBeenCalled();
    });
  });
});
