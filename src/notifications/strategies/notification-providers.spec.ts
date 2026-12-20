import { initializeApp } from 'firebase-admin/app';
import { Types } from 'mongoose';
import { AccountService } from '../../account/account.service';
import { LANGUAGES } from '../../settings/entities/language.entity';
import { TranslatorService } from '../../translator/translator.service';
import { InstallationsService } from '../delivery/installations.service';
import { Installation, Intent } from '../delivery/notification.models';
import { NOTIFICATION_EVENT as Event } from '../entities/notification-event.entity';
import { NotificationText } from '../templates/notification-text';
import { TemplateCacheService } from '../templates/template-cache.service';
import { EmailStrategy } from './email.strategy';
import { PushStrategy } from './push.strategy';
import { TelegramService } from './telegram.service';
import { TelegramStrategy } from './telegram.strategy';

jest.mock('firebase-admin/app', () => ({
  getApps: jest.fn().mockReturnValue([]),
  initializeApp: jest.fn(),
}));

describe('notification providers', () => {
  const accountId = new Types.ObjectId();
  const intent: Intent = {
    _id: new Types.ObjectId(),
    accountId,
    akey: 'abcdef',
    eventType: Event.THRESHOLD_REACHED,
    eventAt: new Date(),
    occurrenceKey: 'example',
    expanded: false,
    logId: '0123456789abcdef01234567',
    values: { soc: 75 },
  };
  const translator = new TranslatorService();
  const templates = new TemplateCacheService();
  const text = new NotificationText(translator);
  const credentials = { _id: accountId, token: 'mock-unsubscribe-token' };
  const accounts = {
    findOne: jest.fn().mockResolvedValue(credentials),
  } as unknown as AccountService;
  const env = { ...process.env };
  let transport: jest.SpyInstance;
  const getAccessToken = jest.fn();
  const initializeFirebase = jest.mocked(initializeApp);

  const context = {
    intent,
    language: 'unknown' as LANGUAGES,
    deliveryId: 'mock-delivery-id',
    expiresAt: new Date(Date.now() + 10_000),
  };

  beforeAll(() => {
    translator.onModuleInit();
    templates.onModuleInit();
  });

  beforeEach(() => {
    transport = jest.spyOn(global, 'fetch');
    process.env.RESEND_API_KEY = 'mock-api-key';
    process.env.MAIL_SENDER_ADDRESS = 'sender@example.com';
    getAccessToken
      .mockReset()
      .mockResolvedValue({ access_token: 'mock-access-token' });
    initializeFirebase.mockReset().mockReturnValue({
      name: 'evnotify-push',
      options: { credential: { getAccessToken } },
    });
  });

  afterEach(() => {
    transport.mockRestore();
    process.env = { ...env };
  });

  it('honors provider delays, handles resolved errors and sends the stable email idempotency key', async () => {
    const strategy = new EmailStrategy(accounts, translator, templates, text);
    const send = () =>
      strategy.send({ ...context, destination: 'recipient@example.com' });
    transport.mockResolvedValueOnce(
      new Response('{}', { status: 429, headers: { 'Retry-After': '180' } }),
    );
    await expect(send()).resolves.toEqual({
      status: 'retry',
      category: 'rate_limit',
      retryAfterMs: 180_000,
    });
    transport.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { statusCode: 422 } })),
    );
    await expect(send()).resolves.toMatchObject({ status: 'permanent' });
    transport.mockRejectedValueOnce(new Error('Network failed'));
    await expect(send()).resolves.toMatchObject({ status: 'retry' });
    transport.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'mock-message' })),
    );
    await expect(send()).resolves.toEqual({ status: 'accepted' });
    const [, options] = transport.mock.lastCall;
    expect(options.headers['Idempotency-Key']).toBe(context.deliveryId);
    expect(JSON.parse(options.body)).toMatchObject({
      subject: 'Desired state of charge reached with 75%',
      html: expect.stringContaining('token=mock-unsubscribe-token'),
    });
  });

  it('awaits Telegram acceptance and classifies a rejection', async () => {
    const sendMessage = jest
      .fn()
      .mockRejectedValueOnce({
        response: {
          statusCode: 429,
          body: { parameters: { retry_after: 90 } },
        },
      })
      .mockResolvedValueOnce({});
    const strategy = new TelegramStrategy(
      { bot: { sendMessage } } as unknown as TelegramService,
      text,
    );
    await expect(
      strategy.send({ ...context, destination: 42 }),
    ).resolves.toEqual({
      status: 'retry',
      category: 'rate_limit',
      retryAfterMs: 90_000,
    });
    await expect(
      strategy.send({ ...context, destination: 42 }),
    ).resolves.toEqual({ status: 'accepted' });
    expect(sendMessage).toHaveBeenLastCalledWith(
      42,
      expect.stringContaining('75%'),
    );
  });

  it('limits FCM TTL, uses generic localized content and invalidates only the rejected registration', async () => {
    const invalidate = jest.fn();
    const strategy = new PushStrategy(
      { invalidate } as unknown as InstallationsService,
      translator,
    );
    const destination = {
      token: 'mock-device-token',
      tokenVersion: 'mock-version',
    } as Installation;
    const pushContext = {
      ...context,
      expiresAt: new Date(Date.now() + 10_000),
      destination,
    };
    transport.mockResolvedValueOnce(
      new Response(JSON.stringify({ name: 'mock-message' })),
    );
    await expect(strategy.send(pushContext)).resolves.toEqual({
      status: 'accepted',
    });
    const [url, options] = transport.mock.lastCall;
    expect(initializeFirebase).toHaveBeenCalledWith(undefined, 'evnotify-push');
    expect(url).toBe(
      'https://fcm.googleapis.com/v1/projects/evnotify-83da7/messages:send',
    );
    const { message } = JSON.parse(options.body);
    expect(message.notification).toEqual({
      title: 'EVNotify',
      body: 'Your charge target was reached.',
    });
    expect(message.data).toEqual({
      eventId: intent._id.toString(),
      eventType: intent.eventType,
      logId: intent.logId,
    });
    expect(Number.parseFloat(message.android.ttl)).toBeLessThanOrEqual(10);
    expect(message.android.ttl).toMatch(/s$/);

    transport.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            details: [
              {
                '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
                errorCode: 'UNREGISTERED',
              },
            ],
          },
        }),
        { status: 404 },
      ),
    );
    await expect(strategy.send(pushContext)).resolves.toEqual({
      status: 'permanent',
      category: 'token_unregistered',
    });
    expect(invalidate).toHaveBeenCalledWith(destination);
    transport.mockResolvedValueOnce(
      new Response('{}', { status: 503, headers: { 'Retry-After': '120' } }),
    );
    await expect(strategy.send(pushContext)).resolves.toMatchObject({
      status: 'retry',
      retryAfterMs: 120_000,
    });
  });

  it('uses the project from the Firebase SDK configuration', async () => {
    initializeFirebase.mockReturnValueOnce({
      name: 'evnotify-push',
      options: { projectId: 'staging-project', credential: { getAccessToken } },
    });
    const strategy = new PushStrategy({} as InstallationsService, translator);
    transport.mockResolvedValueOnce(
      new Response(JSON.stringify({ name: 'mock-message' })),
    );
    await expect(
      strategy.send({
        ...context,
        destination: { token: 'mock-device-token' } as Installation,
      }),
    ).resolves.toEqual({ status: 'accepted' });
    expect(transport.mock.lastCall[0]).toBe(
      'https://fcm.googleapis.com/v1/projects/staging-project/messages:send',
    );
  });

  it('reports missing Firebase credentials without attempting a push', async () => {
    getAccessToken.mockRejectedValueOnce(new Error('Credentials unavailable'));
    const strategy = new PushStrategy({} as InstallationsService, translator);
    await expect(
      strategy.send({
        ...context,
        destination: { token: 'mock-device-token' } as Installation,
      }),
    ).resolves.toEqual({ status: 'permanent', category: 'configuration' });
    expect(transport).not.toHaveBeenCalled();
  });
});
