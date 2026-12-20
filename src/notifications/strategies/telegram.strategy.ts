import { Injectable } from '@nestjs/common';
import { NotificationText } from '../templates/notification-text';
import { TelegramService } from './telegram.service';
import {
  DeliveryContext,
  DeliveryResult,
  failure,
  retryAfter,
  StrategyInterface,
} from './strategy.interface';

@Injectable()
export class TelegramStrategy implements StrategyInterface<number> {
  constructor(
    private readonly telegram: TelegramService,
    private readonly text: NotificationText,
  ) {}

  async send({
    intent,
    destination,
    language,
  }: DeliveryContext<number>): Promise<DeliveryResult> {
    if (!this.telegram.bot) {
      return { status: 'permanent', category: 'configuration' };
    }
    try {
      await this.telegram.bot.sendMessage(
        destination,
        this.text.message(intent, language),
      );
      return { status: 'accepted' };
    } catch (error) {
      const response = error?.response;
      return failure(
        response?.body?.error_code ?? response?.statusCode,
        retryAfter(
          response?.body?.parameters?.retry_after ??
            response?.headers?.['retry-after'],
        ),
      );
    }
  }
}
