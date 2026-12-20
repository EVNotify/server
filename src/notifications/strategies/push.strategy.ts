import { Injectable } from '@nestjs/common';
import {
  App,
  applicationDefault,
  getApps,
  initializeApp,
} from 'firebase-admin/app';
import { TranslatorService } from '../../translator/translator.service';
import { InstallationsService } from '../delivery/installations.service';
import { Installation } from '../delivery/notification.models';
import {
  DeliveryContext,
  DeliveryResult,
  failure,
  retryAfter,
  StrategyInterface,
} from './strategy.interface';

interface FcmResponse {
  name?: string;
  error?: {
    details?: { '@type'?: string; errorCode?: string }[];
  };
}

@Injectable()
export class PushStrategy implements StrategyInterface<Installation> {
  private firebase?: App;

  constructor(
    private readonly installations: InstallationsService,
    private readonly translator: TranslatorService,
  ) {}

  async send(context: DeliveryContext<Installation>): Promise<DeliveryResult> {
    const { intent, language, destination, expiresAt, signal } = context;
    const projectId = process.env.FIREBASE_PROJECT_ID;
    if (!projectId) {
      return { status: 'permanent', category: 'configuration' };
    }

    let accessToken: string;
    try {
      const name = 'evnotify-push';
      this.firebase ??=
        getApps().find((candidate) => candidate.name === name) ??
        initializeApp({ projectId, credential: applicationDefault() }, name);
      accessToken = (await this.firebase.options.credential.getAccessToken())
        .access_token;
    } catch (error) {
      const status = error?.response?.status;
      if (
        status === 429 ||
        status >= 500 ||
        ['EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET'].includes(error?.code)
      ) {
        return failure(status);
      }
      return { status: 'permanent', category: 'configuration' };
    }

    const now = Date.now();
    const ttl = Math.min(60 * 60 * 1000, +expiresAt - now);
    if (ttl <= 0) {
      return { status: 'permanent', category: 'expired' };
    }
    const message = {
      token: destination.token,
      notification: {
        title: this.translator.translate('push.notification.title', language),
        body: this.translator.translate(
          'push.notification.' + intent.eventType.toLowerCase(),
          language,
        ),
      },
      data: {
        eventId: intent._id.toString(),
        eventType: intent.eventType,
        ...(intent.logId ? { logId: intent.logId } : {}),
      },
      android: { ttl: String(ttl / 1000) + 's' },
      apns: {
        headers: { 'apns-expiration': String(Math.floor((now + ttl) / 1000)) },
      },
    };

    let response: Response;
    try {
      response = await fetch(
        'https://fcm.googleapis.com/v1/projects/' +
          encodeURIComponent(projectId) +
          '/messages:send',
        {
          method: 'POST',
          signal,
          headers: {
            Authorization: 'Bearer ' + accessToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message }),
        },
      );
    } catch {
      return signal?.aborted
        ? { status: 'retry', category: 'timeout' }
        : failure();
    }

    const result = (await response.json().catch(() => undefined)) as
      | FcmResponse
      | undefined;
    if (response.ok && result?.name) {
      return { status: 'accepted' };
    }
    const code = result?.error?.details?.find(
      (detail) =>
        detail['@type'] ===
        'type.googleapis.com/google.firebase.fcm.v1.FcmError',
    )?.errorCode;
    if (code === 'UNREGISTERED') {
      await this.installations.invalidate(destination);
      return { status: 'permanent', category: 'token_unregistered' };
    }
    return failure(
      response.ok ? undefined : response.status,
      retryAfter(response.headers.get('retry-after')),
    );
  }
}
