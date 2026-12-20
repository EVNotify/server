import { Injectable } from '@nestjs/common';
import { distance, point } from '@turf/turf';
import { sampleSoc } from '../../notifications/delivery/notification-policy';
import { Log } from '../schemas/log.schema';
import { Sync } from '../schemas/sync.schema';

@Injectable()
export class MetadataHandler {
  syncMetadata(log: Log, sync: Sync): Partial<Log> {
    const soc = sampleSoc(sync);
    log.startSOC ??= soc;
    if (soc !== undefined) {
      log.currentSOC = soc;
    }
    log.startODO ??= sync.odo;
    log.startCEC ??= sync.cec;
    log.startCED ??= sync.ced;
    this.setSummarizedMetadata(log, sync);
    return {
      startSOC: log.startSOC,
      currentSOC: log.currentSOC,
      startODO: log.startODO,
      startCEC: log.startCEC,
      startCED: log.startCED,
      averageKW: log.averageKW,
      averageSpeed: log.averageSpeed,
      distance: log.distance,
      rechargedKWh: log.rechargedKWh,
      dischargedKWh: log.dischargedKWh,
    };
  }

  private setSummarizedMetadata(log: Log, sync: Sync) {
    const summarizableFields = [
      'dcBatteryPower',
      'speed',
      'latitude',
      'longitude',
      'cec',
      'ced',
    ];

    if (
      !Object.keys(sync).some((field) => summarizableFields.includes(field))
    ) {
      return;
    }

    const averageKWs = [];
    const averageSpeeds = [];
    const distances = []; // also support ODO?

    log.history.forEach((entry) => {
      if (entry.dcBatteryPower != null) {
        averageKWs.push(entry.dcBatteryPower);
      }

      if (entry.speed != null) {
        averageSpeeds.push(entry.speed);
      }

      if (entry.latitude != null && entry.longitude != null) {
        distances.push({
          latitude: entry.latitude,
          longitude: entry.longitude,
        });
      }
    });

    if (sync.dcBatteryPower != null) {
      log.averageKW =
        averageKWs.reduce((a, b) => a + b, sync.dcBatteryPower) /
        (averageKWs.length + 1);
    }

    if (sync.speed != null) {
      log.averageSpeed =
        averageSpeeds.reduce((a, b) => a + b, sync.speed) /
        (averageSpeeds.length + 1);
    }

    let totalDistance = 0;

    if (sync.latitude != null && sync.longitude != null) {
      distances.push({
        latitude: sync.latitude,
        longitude: sync.longitude,
      });
    }

    distances.forEach((coord, index) => {
      if (index === 0) {
        return;
      }

      const currentCoord = point([coord.longitude, coord.latitude]);
      const previousCoord = point([
        distances[index - 1].longitude,
        distances[index - 1].latitude,
      ]);

      totalDistance += distance(previousCoord, currentCoord);
    });

    log.distance = parseFloat(totalDistance.toFixed(2));

    if (sync.cec != null && log.startCEC != null) {
      const amount = parseFloat((sync.cec - log.startCEC).toFixed(1));
      log.rechargedKWh = amount > 0 ? amount : 0;
    }

    if (sync.ced != null && log.startCED != null) {
      const amount = parseFloat((sync.ced - log.startCED).toFixed(1));
      log.dischargedKWh = amount > 0 ? amount : 0;
    }
  }

  endMetadata(log: Log, endDate: Date): Partial<Log> {
    const metadata: Partial<Log> = { endDate };
    for (const sync of log.history ?? []) {
      metadata.endSOC = sampleSoc(sync) ?? metadata.endSOC;
      metadata.endODO = sync.odo ?? metadata.endODO;
      metadata.endCEC = sync.cec ?? metadata.endCEC;
      metadata.endCED = sync.ced ?? metadata.endCED;
    }
    return metadata;
  }
}
