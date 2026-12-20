import { LANGUAGES } from '../../settings/entities/language.entity';
import { Intent } from '../delivery/notification.models';

export type DeliveryResult =
  | { status: 'accepted' }
  | { status: 'permanent'; category: string }
  | { status: 'retry'; category: string; retryAfterMs?: number };

export interface DeliveryContext<Destination> {
  intent: Intent;
  destination: Destination;
  language?: LANGUAGES;
  deliveryId: string;
  expiresAt: Date;
  signal?: AbortSignal;
}

export interface StrategyInterface<Destination> {
  send(context: DeliveryContext<Destination>): Promise<DeliveryResult>;
}

export function failure(
  status?: number,
  retryAfterMs?: number,
): DeliveryResult {
  if (status === 429) {
    return { status: 'retry', category: 'rate_limit', retryAfterMs };
  }
  if (status === undefined || status === 408 || status >= 500) {
    return { status: 'retry', category: 'provider_unavailable', retryAfterMs };
  }
  return { status: 'permanent', category: 'recipient_or_configuration' };
}

export function retryAfter(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(String(value));
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}
