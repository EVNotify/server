import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AccountModule } from '../account/account.module';
import { Account, AccountSchema } from '../account/schemas/account.schema';
import { Log, LogSchema } from '../logs/schemas/log.schema';
import { LogsModule } from '../logs/logs.module';
import { SettingsModule } from '../settings/settings.module';
import { Settings, SettingsSchema } from '../settings/schemas/settings.schema';
import { TranslatorService } from '../translator/translator.service';
import { InstallationsService } from './delivery/installations.service';
import { NotificationIntakeModule } from './delivery/notification-intake.module';
import { NotificationWorker } from './delivery/notification-worker';
import {
  DELIVERY_MODEL,
  DeliverySchema,
  INSTALLATION_MODEL,
  InstallationSchema,
  INTENT_MODEL,
  IntentSchema,
} from './delivery/notification.models';
import { WeeklyScheduler } from './delivery/weekly-scheduler';
import { InstallationsController } from './installations.controller';
import { NotificationController } from './notification.controller';
import { EmailStrategy } from './strategies/email.strategy';
import { PushStrategy } from './strategies/push.strategy';
import { TelegramService } from './strategies/telegram.service';
import { TelegramStrategy } from './strategies/telegram.strategy';
import { NotificationText } from './templates/notification-text';
import { TemplateCacheService } from './templates/template-cache.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Account.name, schema: AccountSchema },
      { name: Settings.name, schema: SettingsSchema },
      { name: Log.name, schema: LogSchema },
      { name: INTENT_MODEL, schema: IntentSchema },
      { name: DELIVERY_MODEL, schema: DeliverySchema },
      { name: INSTALLATION_MODEL, schema: InstallationSchema },
    ]),
    AccountModule,
    SettingsModule,
    LogsModule,
    NotificationIntakeModule,
  ],
  controllers: [NotificationController, InstallationsController],
  providers: [
    EmailStrategy,
    TelegramStrategy,
    PushStrategy,
    TelegramService,
    NotificationText,
    TemplateCacheService,
    TranslatorService,
    InstallationsService,
    NotificationWorker,
    WeeklyScheduler,
  ],
})
export class NotificationsModule {}
