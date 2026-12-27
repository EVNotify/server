import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  effectiveNotificationEvents,
  NotificationEventsDto,
} from '../notification-events';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsNumber,
  IsOptional,
  IsObject,
  ValidateNested,
  ValidateIf,
  IsPositive,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { CARS } from '../entities/car.entity';
import { CONSUMPTION_UNITS } from '../entities/consumption.entity';
import { LANGUAGES } from '../entities/language.entity';
import { RANGE_UNITS } from '../entities/range.entity';
import { Settings } from '../schemas/settings.schema';

// TODO can this be done better?
export const FIELDS = [
  'logSummary',
  'notificationEvents',
  'socThreshold',
  'language',
  'car',
  'capacity',
  'consumption',
  'consumptionUnit',
  'rangeUnit',
  'device',
  'email',
  'telegram',
];

export class SettingDto {
  constructor(settings?: Settings | null, includeEvents = false) {
    if (includeEvents) {
      this.notificationEvents = effectiveNotificationEvents(
        settings?.notificationEvents,
      );
      // Legacy alias: the stored default of true was never an opt-in.
      this.logSummary = this.notificationEvents.logFinished;
    }
    this.socThreshold = settings?.socThreshold;
    this.language = settings?.language;
    this.car = settings?.car;
    this.capacity = settings?.capacity;
    this.consumption = settings?.consumption;
    this.consumptionUnit = settings?.consumptionUnit;
    this.rangeUnit = settings?.rangeUnit;
    this.device = settings?.device;
    this.email = settings?.email;
    this.telegram = settings?.telegram;
  }

  @IsBoolean()
  @IsOptional()
  logSummary?: boolean;

  @ApiPropertyOptional({ type: NotificationEventsDto })
  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => NotificationEventsDto)
  notificationEvents?: NotificationEventsDto;

  @IsNumber()
  @Min(10)
  @Max(100)
  @IsOptional()
  socThreshold?: number;

  @IsEnum(LANGUAGES)
  @IsOptional()
  language?: LANGUAGES;

  @IsEnum(CARS)
  @IsOptional()
  car?: CARS;

  @IsNumber()
  @IsPositive()
  @IsOptional()
  capacity?: number;

  @IsNumber()
  @IsPositive()
  @IsOptional()
  consumption?: number;

  @IsEnum(CONSUMPTION_UNITS)
  @IsOptional()
  consumptionUnit?: CONSUMPTION_UNITS;

  @IsEnum(RANGE_UNITS)
  @IsOptional()
  rangeUnit?: RANGE_UNITS;

  @IsString()
  @IsOptional()
  device?: string;

  @IsEmail()
  @IsOptional()
  email?: string;

  @IsNumber()
  @IsOptional()
  telegram?: number;
}
