import * as TelegramBot from 'node-telegram-bot-api';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { SettingsService } from '../../settings/settings.service';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Settings } from '../../settings/schemas/settings.schema';
import { Account } from '../../account/schemas/account.schema';
import { TranslatorService } from '../../translator/translator.service';
import { LogsService } from '../../logs/logs.service';
import { LANGUAGES } from '../../settings/entities/language.entity';
import { TelegramUserDto } from '../dto/telegram-user.dto';

@Injectable()
export class TelegramService implements OnModuleDestroy {
  public readonly bot?: TelegramBot;
  private readonly logger = new Logger(TelegramService.name);

  constructor(
    private readonly logsService: LogsService,
    private readonly translator: TranslatorService,
    private readonly settings: SettingsService,
    @InjectModel(Settings.name) private settingsModel: Model<Settings>,
    @InjectModel(Account.name) private accountModel: Model<Account>,
  ) {
    if (!process.env.TELEGRAM_BOT_TOKEN) {
      return;
    }
    this.bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, {
      polling: process.env.TELEGRAM_POLLING_ENABLED !== 'false',
      // The bot supplies the URL for each request.
      request: { timeout: 30_000 } as TelegramBot.ConstructorOptions['request'],
    });
    this.bot.on('polling_error', () =>
      this.logger.warn('Telegram polling failed'),
    );

    const commands = {
      start: this.sendStartMessage,
      help: this.sendHelpMessage,
      subscribe: this.sendSubscriptionMessage,
      unsubscribe: this.sendUnsubscriptionMessage,
      soc: this.sendSoCMessage,
      location: this.sendLocationMessage,
      extended: this.sendExtendedMessage,
      all: this.sendCombinedMessage,
    };
    for (const [command, handler] of Object.entries(commands)) {
      this.bot.onText(
        new RegExp('/' + command + '\\W*(\\w+)?', 'i'),
        (msg, match) => {
          void handler
            .call(this, msg.chat.id, match?.[1])
            .catch(() => this.logger.warn('Telegram command failed'));
        },
      );
    }
  }

  async onModuleDestroy() {
    if (this.bot?.isPolling()) {
      await this.bot.stopPolling({ cancel: true });
    }
  }

  private async retrieveUser(
    telegramId: number,
    akey: string = null,
  ): Promise<TelegramUserDto | null> {
    const query = akey
      ? {
          telegram: telegramId,
          akey,
        }
      : {
          telegram: telegramId,
        };
    const setting = await this.settingsModel.findOne(query).select('akey');

    if (!setting) {
      return null;
    }

    return new TelegramUserDto(
      telegramId,
      setting.akey,
      setting.language ?? LANGUAGES.en,
    );
  }

  private async sendStartMessage(
    telegramId: number,
    language: string = null,
  ): Promise<void> {
    const locale = LANGUAGES[language] || LANGUAGES.en;

    await this.bot.sendMessage(
      telegramId,
      this.translator.translate('telegram.message.start', locale),
    );
  }

  private async sendErrorMessage(telegramId: number): Promise<void> {
    await this.bot.sendMessage(
      telegramId,
      this.translator.translate('telegram.message.error', LANGUAGES.en),
    );
  }

  private async linkViaToken(telegramId: number, token: string): Promise<void> {
    const user = await this.accountModel.findOne({
      token,
    });

    if (!user) {
      await this.sendErrorMessage(telegramId);
      return;
    }

    const existingLink = await this.settingsModel.findOne({
      akey: user.akey,
      telegram: telegramId,
    });

    if (existingLink) {
      await this.bot.sendMessage(
        telegramId,
        this.translator.translate(
          'telegram.message.already_subscribed',
          existingLink.language ?? LANGUAGES.en,
        ),
      );
      return;
    }

    await this.settings.update(user.akey, { telegram: telegramId });

    await this.bot.sendMessage(
      telegramId,
      this.translator.translate('telegram.message.subscribed'),
    );
  }

  private async sendSubscriptionMessage(
    telegramId: number,
    akey?: string,
  ): Promise<void> {
    if (akey) {
      await this.linkViaToken(telegramId, akey);
      return;
    }

    const message = await this.bot.sendMessage(
      telegramId,
      this.translator.translate('telegram.message.subscribe'),
      {
        reply_markup: {
          force_reply: true,
        },
      },
    );

    this.bot.onReplyToMessage(telegramId, message.message_id, (reply) => {
      void this.linkViaToken(telegramId, reply.text).catch(() =>
        this.logger.warn('Telegram subscription failed'),
      );
    });
  }

  private async sendUnsubscriptionMessage(
    telegramId: number,
    akey: string = null,
  ): Promise<void> {
    const user = await this.retrieveUser(telegramId, akey);

    if (!user) {
      await this.sendErrorMessage(telegramId);
      return;
    }

    const query = akey
      ? {
          telegram: telegramId,
          akey,
        }
      : {
          telegram: telegramId,
        };

    const links = await this.settingsModel.find(query).select('akey').lean();
    await Promise.all(
      links.map((link) =>
        this.settings.update(link.akey, { telegram: null }, telegramId),
      ),
    );

    await this.bot.sendMessage(
      telegramId,
      this.translator.translate('telegram.message.unsubscribed', user.language),
    );
  }

  private async sendSoCMessage(
    telegramId: number,
    akey: string = null,
  ): Promise<void> {
    const user = await this.retrieveUser(telegramId, akey);

    if (!user) {
      await this.sendErrorMessage(telegramId);
      return;
    }

    const lastSync = await this.logsService.lastSync(user.akey);

    await this.bot.sendMessage(
      telegramId,
      this.translator.translate('telegram.message.soc_info', user.language, {
        soc: lastSync.socDisplay || lastSync.socBMS,
        updatedAt: lastSync.updatedAt,
      }),
    );
  }

  private async sendHelpMessage(
    telegramId: number,
    language: string = null,
  ): Promise<void> {
    const user = await this.retrieveUser(telegramId);
    const locale = LANGUAGES[language] || LANGUAGES.en;

    await this.bot.sendMessage(
      telegramId,
      this.translator.translate(
        'telegram.message.help',
        locale ?? user?.language ?? LANGUAGES.en,
      ),
    );
  }

  private async sendLocationMessage(
    telegramId: number,
    akey: string = null,
  ): Promise<void> {
    const user = await this.retrieveUser(telegramId, akey);

    if (!user) {
      await this.sendErrorMessage(telegramId);
      return;
    }

    const lastSync = await this.logsService.lastSync(user.akey);

    if (!lastSync.latitude || !lastSync.longitude) {
      await this.sendErrorMessage(telegramId);
      return;
    }

    await this.bot.sendLocation(
      telegramId,
      lastSync.latitude,
      lastSync.longitude,
    );
    await this.bot.sendMessage(
      telegramId,
      this.translator.translate(
        'telegram.message.location_info',
        user.language,
        {
          updatedAt: lastSync.updatedAt,
        },
      ),
    );
  }

  private async sendExtendedMessage(
    telegramId: number,
    akey: string = null,
  ): Promise<void> {
    const user = await this.retrieveUser(telegramId, akey);

    if (!user) {
      await this.sendErrorMessage(telegramId);
      return;
    }

    const lastSync = await this.logsService.lastSync(user.akey);

    await this.bot.sendMessage(
      telegramId,
      this.translator.translate(
        'telegram.message.extended_info',
        user.language,
        {
          soh: lastSync.soh,
          charging: this.translator.translate(
            lastSync.charging ? 'yes' : 'no',
            user.language,
          ),
          auxBatteryVoltage: lastSync.auxBatteryVoltage,
          dcBatteryVoltage: lastSync.dcBatteryVoltage,
          dcBatteryCurrent: lastSync.dcBatteryCurrent,
          dcBatteryPower: lastSync.dcBatteryPower,
          batteryMinTemperature: lastSync.batteryMinTemperature,
          batteryMaxTemperature: lastSync.batteryMaxTemperature,
          batteryInletTemperature: lastSync.batteryInletTemperature,
          odo: lastSync.odo,
          updatedAt: lastSync.updatedAt,
        },
      ),
    );
  }

  private async sendCombinedMessage(
    telegramId: number,
    akey: string = null,
  ): Promise<void> {
    await Promise.all([
      this.sendSoCMessage(telegramId, akey),
      this.sendExtendedMessage(telegramId, akey),
      this.sendLocationMessage(telegramId, akey),
    ]);
  }
}
