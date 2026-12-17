import { Module } from '@nestjs/common';
import { AccountModule } from '../account/account.module';
import { LogsModule } from '../logs/logs.module';
import { PremiumModule } from '../premium/premium.module';
import { HomeAssistantController } from './homeassistant.controller';

@Module({
  imports: [AccountModule, LogsModule, PremiumModule],
  controllers: [HomeAssistantController],
})
export class IntegrationsModule {}
