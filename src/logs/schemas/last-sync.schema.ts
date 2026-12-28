import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { AKEY_LENGTH } from '../../account/dto/account.dto';
import { Sync } from './sync.schema';

export type LastSyncDocument = LastSync & Document;

@Schema({ _id: false })
export class ChargingSnapshot {
  @Prop({ required: true })
  observedAt: Date;

  @Prop({ required: true })
  charging: boolean;

  @Prop({ type: Number })
  socDisplay: number | null;

  @Prop({ type: Number })
  dcBatteryPower: number | null;
}

@Schema({
  timestamps: true,
})
export class LastSync extends Sync {
  @Prop({
    required: true,
    minlength: AKEY_LENGTH,
    maxlength: AKEY_LENGTH,
    ref: 'Account',
    unique: true,
  })
  akey: string;

  @Prop()
  updatedAt: Date;

  @Prop({ type: SchemaFactory.createForClass(ChargingSnapshot) })
  chargingSnapshot?: ChargingSnapshot;
}

export const LastSyncSchema = SchemaFactory.createForClass(LastSync);
