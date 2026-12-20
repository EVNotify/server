import { TYPE } from '../../logs/entities/type.entity';
import { Log } from '../../logs/schemas/log.schema';
import { Sync } from '../../logs/schemas/sync.schema';
import { distance } from '@turf/turf';
import { sampleSoc } from './notification-policy';

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function orderedSamples(history: Sync[]): Sync[] {
  return (history ?? [])
    .filter(
      (sample) =>
        sample?.timestamp && Number.isFinite(+new Date(sample.timestamp)),
    )
    .sort(
      (left, right) => +new Date(left.timestamp) - +new Date(right.timestamp),
    );
}

function counterDelta(history: Sync[], field: 'odo' | 'cec' | 'ced') {
  const values = history.filter((sample) => finite(sample[field]));
  if (
    values.length < 2 ||
    +new Date(values[0].timestamp) ===
      +new Date(values[values.length - 1].timestamp) ||
    values.some(
      (sample, index) =>
        sample[field] < 0 ||
        (index > 0 && sample[field] < values[index - 1][field]),
    )
  ) {
    return undefined;
  }
  return values[values.length - 1][field] - values[0][field];
}

function distanceKm(history: Sync[]) {
  const odoDelta = counterDelta(history, 'odo');
  if (odoDelta !== undefined) {
    return odoDelta;
  }
  const points = history.filter(
    (sample) =>
      finite(sample.latitude) &&
      Math.abs(sample.latitude) <= 90 &&
      finite(sample.longitude) &&
      Math.abs(sample.longitude) <= 180,
  );
  if (
    points.length < 2 ||
    +new Date(points[0].timestamp) ===
      +new Date(points[points.length - 1].timestamp)
  ) {
    return undefined;
  }
  let result = 0;
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1];
    const current = points[index];
    result += distance(
      [previous.longitude, previous.latitude],
      [current.longitude, current.latitude],
    );
  }
  return result;
}

export function sessionSummary(
  log: Log,
): Record<string, number | string> | undefined {
  const history = orderedSamples(log.history);
  if (
    !history.length ||
    !log.endDate ||
    !log.startDate ||
    ![TYPE.CHARGE, TYPE.DRIVE].includes(log.type)
  ) {
    return undefined;
  }
  const soc = history.map(sampleSoc).filter((value) => value !== undefined);
  const values = {
    sessionType: log.type,
    finishReason: log.notificationFinishReason ?? 'transition',
    startDate: log.startDate.toISOString(),
    endDate: log.endDate.toISOString(),
    durationMinutes: Math.max(
      0,
      Math.round((+log.endDate - +log.startDate) / 60_000),
    ),
    startSoc: soc[0],
    endSoc: soc[soc.length - 1],
    distanceKm: distanceKm(history),
    chargedKwh: counterDelta(history, 'cec'),
    dischargedKwh: counterDelta(history, 'ced'),
  };
  return Object.fromEntries(
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([field, value]) => [
        field,
        typeof value === 'number' ? Number(value.toFixed(2)) : value,
      ]),
  );
}

export function weeklySummary(logs: Log[], start: Date, end: Date) {
  const charge = logs.filter((log) => log.type === TYPE.CHARGE);
  const drive = logs.filter((log) => log.type === TYPE.DRIVE);
  const values: Record<string, number | string> = {
    weekStart: start.toISOString().slice(0, 10),
    weekEnd: end.toISOString().slice(0, 10),
    chargeCount: charge.length,
    driveCount: drive.length,
  };
  for (const [field, sessions] of [
    ['distanceKm', drive],
    ['chargedKwh', charge],
    ['dischargedKwh', drive],
  ] as const) {
    const measurements = sessions.map(
      (session) => sessionSummary(session)?.[field],
    );
    if (measurements.length && measurements.every(finite)) {
      values[field] = Number(
        measurements.reduce((sum, value) => sum + value, 0).toFixed(2),
      );
    }
  }
  return values;
}
