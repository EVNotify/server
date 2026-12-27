import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { LOG_DATA_SYNCED_EVENT } from '../entities/log.entity';
import { LastSync } from '../schemas/last-sync.schema';
import { Log } from '../schemas/log.schema';
import { Sync } from '../schemas/sync.schema';
import { Injectable, Logger } from '@nestjs/common';

@Injectable()
export class LastSyncHandler {
  private readonly logger = new Logger(LastSyncHandler.name);

  constructor(
    @InjectModel(LastSync.name) private lastSyncModel: Model<LastSync>,
    emitter: EventEmitter2,
  ) {
    emitter.on(LOG_DATA_SYNCED_EVENT, (payload: { log: Log; sync: Sync }) =>
      this.handleSyncEvent(payload),
    );
  }

  async handleSyncEvent(payload: { log: Log; sync: Sync }) {
    try {
      // A new account's first uploads can arrive together, so create or update
      // the entry in one step.
      await this.lastSyncModel.updateOne(
        { akey: payload.log.akey },
        // Mongoose removes unknown fields such as the timestamp from the object
        // it gets, and other listeners still need them.
        { $set: { ...payload.sync } },
        { upsert: true },
      );
    } catch (error) {
      // Nothing awaits this listener. A rejection would stop the server.
      this.logger.error('Last sync could not be updated', error);
    }
  }
}
