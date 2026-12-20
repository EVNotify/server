import { Injectable } from '@nestjs/common';
import { AccountService } from '../../account/account.service';
import { TranslatorService } from '../../translator/translator.service';
import { NotificationText } from '../templates/notification-text';
import { TemplateCacheService } from '../templates/template-cache.service';
import {
  DeliveryContext,
  DeliveryResult,
  failure,
  retryAfter,
  StrategyInterface,
} from './strategy.interface';

@Injectable()
export class EmailStrategy implements StrategyInterface<string> {
  constructor(
    private readonly accounts: AccountService,
    private readonly translator: TranslatorService,
    private readonly templates: TemplateCacheService,
    private readonly text: NotificationText,
  ) {}

  async send(context: DeliveryContext<string>): Promise<DeliveryResult> {
    const { intent, destination, deliveryId, language } = context;
    const event = intent.eventType.toLowerCase();
    const template = this.templates.getTemplate(event, language);
    if (!template) {
      return { status: 'permanent', category: 'missing_template' };
    }
    if (!process.env.RESEND_API_KEY || !process.env.MAIL_SENDER_ADDRESS) {
      return { status: 'permanent', category: 'configuration' };
    }
    const account = await this.accounts.findOne(intent.akey);
    if (!account || !account._id?.equals(intent.accountId)) {
      return { status: 'permanent', category: 'account_unavailable' };
    }
    const data = {
      ...intent.values,
      akey: intent.akey,
      token: account.token,
      message: this.text.message(intent, language),
    };
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: context.signal,
        headers: {
          Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
          'Content-Type': 'application/json',
          'Idempotency-Key': deliveryId,
        },
        body: JSON.stringify({
          from: process.env.MAIL_SENDER_ADDRESS,
          to: destination,
          subject: this.translator.translate(
            'email_subject_' + event,
            language,
            data,
          ),
          html: template(data),
        }),
      });
      const delay = retryAfter(response.headers.get('retry-after'));
      if (!response.ok) {
        return failure(response.status, delay);
      }
      const result = (await response.json()) as {
        id?: string;
        error?: { name?: string; statusCode?: number };
      };
      if (result.error) {
        return failure(
          result.error.name === 'rate_limit_exceeded'
            ? 429
            : result.error.statusCode,
          delay,
        );
      }
      return result.id
        ? { status: 'accepted' }
        : { status: 'retry', category: 'invalid_provider_response' };
    } catch (error) {
      return context.signal?.aborted
        ? { status: 'retry', category: 'timeout' }
        : failure(error?.statusCode);
    }
  }
}
