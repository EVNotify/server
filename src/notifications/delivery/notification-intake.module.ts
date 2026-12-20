import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Account, AccountSchema } from '../../account/schemas/account.schema';
import { Log, LogSchema } from '../../logs/schemas/log.schema';
import { SettingsModule } from '../../settings/settings.module';
import { NotificationIntake } from './notification-intake';
import { NotificationStore } from './notification-store';
import {
  CONTROL_MODEL,
  ControlSchema,
  INTENT_MODEL,
  IntentSchema,
  STATE_MODEL,
  StateSchema,
} from './notification.models';

@Module({
  imports: [
    SettingsModule,
    MongooseModule.forFeature([
      { name: Account.name, schema: AccountSchema },
      { name: Log.name, schema: LogSchema },
      { name: INTENT_MODEL, schema: IntentSchema },
      { name: CONTROL_MODEL, schema: ControlSchema },
      { name: STATE_MODEL, schema: StateSchema },
    ]),
  ],
  providers: [NotificationIntake, NotificationStore],
  exports: [NotificationIntake, NotificationStore],
})
export class NotificationIntakeModule {}
