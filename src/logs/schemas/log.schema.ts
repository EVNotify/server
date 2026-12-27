import type { NotificationSample } from '../../notifications/delivery/notification-intake';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { AKEY_LENGTH } from '../../account/dto/account.dto';
import { STATUS } from '../entities/status.entity';
import { Sync } from './sync.schema';
import { TYPE } from '../entities/type.entity';

export type LogDocument = Log & Document;

@Schema({
  timestamps: {
    createdAt: 'startDate',
  },
})
export class Log {
  _id: Types.ObjectId;

  updatedAt: Date;

  __v?: number;

  @Prop({ select: false })
  notificationActive?: boolean;

  @Prop({ type: [Object], select: false, default: undefined })
  notificationSamples?: NotificationSample[];

  @Prop({ select: false })
  notificationFinishedPending?: boolean;

  @Prop()
  notificationFinishReason?: 'transition' | 'timeout';

  @Prop({ type: Types.ObjectId })
  notificationOwnerId?: Types.ObjectId;

  @Prop()
  notificationLastLiveAt?: Date;

  @Prop({
    required: true,
    minlength: AKEY_LENGTH,
    maxlength: AKEY_LENGTH,
    ref: 'Account',
  })
  akey: string;

  @Prop()
  title: string;

  @Prop({
    required: true,
    default: STATUS.RUNNING,
    enum: STATUS,
  })
  status: STATUS;

  @Prop({
    required: true,
    default: TYPE.UNKNOWN,
    enum: TYPE,
  })
  type: TYPE;

  @Prop()
  startDate: Date;

  @Prop()
  endDate: Date;

  @Prop({
    min: 0,
    max: 100,
  })
  startSOC: number;

  @Prop({
    min: 0,
    max: 100,
  })
  currentSOC: number;

  @Prop({
    min: 0,
    max: 100,
  })
  endSOC: number;

  @Prop({
    min: 0,
  })
  startODO: number;

  @Prop({
    min: 0,
  })
  endODO: number;

  @Prop({
    min: 0,
  })
  startCEC: number;

  @Prop({
    min: 0,
  })
  endCEC: number;

  @Prop({
    min: 0,
  })
  startCED: number;

  @Prop({
    min: 0,
  })
  endCED: number;

  @Prop()
  averageKW: number;

  @Prop({
    min: 0,
  })
  distance: number;

  @Prop({
    min: 0,
  })
  averageSpeed: number;

  @Prop({
    min: 0,
  })
  rechargedKWh: number;

  @Prop({
    min: 0,
  })
  dischargedKWh: number;

  @Prop({ type: [Sync] })
  history: Sync[];

  @Prop()
  thresholdReached: Date;

  @Prop({ type: Types.ObjectId, ref: 'Station' })
  station: Types.ObjectId;
}

export const LogSchema = SchemaFactory.createForClass(Log);

LogSchema.index(
  { akey: 1 },
  {
    unique: true,
    partialFilterExpression: { notificationActive: true },
  },
);
LogSchema.index(
  { akey: 1, 'notificationSamples.0': 1 },
  {
    partialFilterExpression: { 'notificationSamples.0': { $exists: true } },
  },
);
// The recovery scan covers all accounts, so it cannot use the akey index above.
LogSchema.index(
  { 'notificationSamples.0': 1 },
  {
    partialFilterExpression: { 'notificationSamples.0': { $exists: true } },
  },
);
LogSchema.index({ notificationFinishedPending: 1 }, { sparse: true });
LogSchema.index({ akey: 1, status: 1, endDate: 1 });
