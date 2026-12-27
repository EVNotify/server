import { Schema, Types } from 'mongoose';
import { NOTIFICATION_EVENT } from '../entities/notification-event.entity';

export const INTENT_MODEL = 'NotificationIntent';
export const DELIVERY_MODEL = 'NotificationDelivery';
export const CONTROL_MODEL = 'NotificationControl';
export const STATE_MODEL = 'NotificationState';
export const INSTALLATION_MODEL = 'NotificationInstallation';

export type Channel = 'email' | 'telegram' | 'push';
export type DeliveryStatus =
  | 'pending'
  | 'leased'
  | 'sent'
  | 'skipped'
  | 'failed';
export type Platform = 'android' | 'ios';

export interface Occurrence {
  eventType: NOTIFICATION_EVENT;
  occurrenceKey: string;
  eventAt: Date;
  eligibleAt?: Date;
  logId?: string;
  values?: Record<string, number | string>;
}

export interface Intent extends Occurrence {
  _id: Types.ObjectId;
  akey: string;
  accountId: Types.ObjectId;
  expanded: boolean;
}

export interface Delivery {
  _id: Types.ObjectId;
  intentId: Types.ObjectId;
  channel: Channel;
  recipientKey: string;
  status: DeliveryStatus;
  attempts: number;
  dueAt: Date;
  expiresAt: Date;
  claimId?: string;
  leaseUntil?: Date;
  failure?: string;
}

export interface NotificationControl {
  _id: string;
  activatedAt: Date;
  checkpointAt?: Date;
}

export interface NotificationState {
  akey: string;
  accountId: Types.ObjectId;
  version: number;
  sourceAt?: Date;
  receivedAt?: Date;
  charging?: boolean;
  soc?: number;
  logId?: string;
  sampleKey?: string;
  offlineDueAt?: Date;
  pending: Occurrence[];
}

export interface Installation {
  _id: Types.ObjectId;
  akey: string;
  accountId: Types.ObjectId;
  installationId: string;
  token: string;
  platform: Platform;
  enabled: boolean;
  updatedAt: Date;
  destinationSince: Date;
  tokenVersion: string;
  invalidatedAt?: Date | null;
}

const occurrence = {
  eventType: { type: String, required: true },
  occurrenceKey: { type: String, required: true },
  eventAt: { type: Date, required: true },
  eligibleAt: Date,
  logId: String,
  values: Schema.Types.Mixed,
};

export const IntentSchema = new Schema<Intent>({
  ...occurrence,
  akey: { type: String, required: true },
  accountId: { type: Schema.Types.ObjectId, required: true },
  expanded: { type: Boolean, default: false },
});
IntentSchema.index(
  { akey: 1, eventType: 1, occurrenceKey: 1 },
  { unique: true },
);
IntentSchema.index(
  { eventAt: 1, _id: 1 },
  { partialFilterExpression: { expanded: false } },
);

export const DeliverySchema = new Schema<Delivery>({
  intentId: { type: Schema.Types.ObjectId, required: true },
  channel: { type: String, required: true },
  recipientKey: { type: String, required: true },
  status: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  dueAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  claimId: String,
  leaseUntil: Date,
  failure: String,
});
DeliverySchema.index(
  { intentId: 1, channel: 1, recipientKey: 1 },
  { unique: true },
);
DeliverySchema.index({ status: 1, dueAt: 1 });
DeliverySchema.index({ status: 1, leaseUntil: 1 });
DeliverySchema.index({ status: 1, expiresAt: 1 });

export const ControlSchema = new Schema<NotificationControl>({
  _id: String,
  activatedAt: { type: Date, required: true },
  checkpointAt: Date,
});

export const StateSchema = new Schema<NotificationState>({
  akey: { type: String, required: true },
  accountId: { type: Schema.Types.ObjectId, required: true, unique: true },
  version: { type: Number, default: 0 },
  sourceAt: Date,
  receivedAt: Date,
  charging: Boolean,
  soc: Number,
  logId: String,
  sampleKey: String,
  offlineDueAt: Date,
  pending: [new Schema(occurrence, { _id: false })],
});
StateSchema.index({ offlineDueAt: 1 }, { sparse: true });
StateSchema.index({ 'pending.eventAt': 1 }, { sparse: true });

export const InstallationSchema = new Schema<Installation>({
  akey: { type: String, required: true },
  accountId: { type: Schema.Types.ObjectId, required: true, index: true },
  installationId: { type: String, required: true, unique: true },
  token: { type: String, required: true, unique: true },
  platform: { type: String, required: true },
  enabled: { type: Boolean, required: true },
  updatedAt: { type: Date, required: true },
  destinationSince: { type: Date, required: true },
  tokenVersion: { type: String, required: true },
  invalidatedAt: Date,
});
