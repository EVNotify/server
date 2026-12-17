import {
  Controller,
  DefaultValuePipe,
  Get,
  Header,
  Param,
  ParseBoolPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../account/account.guard';
import { LogsService } from '../logs/logs.service';
import { LastSyncDto } from '../logs/dto/last-sync.dto';
import { PremiumService } from '../premium/premium.service';

const PREMIUM_FIELDS = [
  'speed',
  'charging',
  'socDisplay',
  'socBMS',
  'soh',
  'slowChargePort',
  'normalChargePort',
  'rapidChargePort',
  'odo',
  'auxBatteryVoltage',
  'dcBatteryVoltage',
  'dcBatteryCurrent',
  'dcBatteryPower',
  'cec',
  'ced',
  'batteryMinTemperature',
  'batteryMaxTemperature',
  'batteryInletTemperature',
  'outsideTemperature',
] as const;
const LOCATION_FIELDS = [
  'latitude',
  'longitude',
  'altitude',
  'accuracy',
] as const;
const BOOLEAN_FIELDS = new Set<string>([
  'charging',
  'slowChargePort',
  'normalChargePort',
  'rapidChargePort',
]);

export interface HomeAssistantResponse {
  premium: boolean;
  premiumUntil: string | null;
  data: Partial<LastSyncDto> & { soc: number | null };
}

@Controller('integrations/homeassistant')
@UseGuards(AuthGuard)
@ApiTags('Home Assistant')
@ApiSecurity('custom-auth')
export class HomeAssistantController {
  constructor(
    private readonly logsService: LogsService,
    private readonly premiumService: PremiumService,
  ) {}

  @Get(':akey')
  @Header('Cache-Control', 'no-store')
  @ApiQuery({
    name: 'includeLocation',
    required: false,
    type: Boolean,
    description: 'Include GPS fields for Premium accounts. Defaults to false.',
  })
  @ApiOkResponse({
    description:
      'Free accounts receive SOC and timestamps. Active Premium adds telemetry; GPS additionally requires includeLocation=true. No uploads yields soc=null.',
    schema: {
      type: 'object',
      required: ['premium', 'premiumUntil', 'data'],
      properties: {
        premium: { type: 'boolean' },
        premiumUntil: { type: 'string', format: 'date-time', nullable: true },
        data: {
          type: 'object',
          required: ['soc'],
          properties: {
            soc: {
              type: 'number',
              nullable: true,
              description: 'Display SOC, falling back to BMS SOC; percent.',
            },
            timestamp: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
            ...Object.fromEntries(
              [...PREMIUM_FIELDS, ...LOCATION_FIELDS].map((key) => [
                key,
                {
                  type: BOOLEAN_FIELDS.has(key) ? 'boolean' : 'number',
                  description:
                    'Premium only. GPS fields also require includeLocation=true.',
                },
              ]),
            ),
          },
        },
      },
    },
  })
  async snapshot(
    @Param('akey') akey: string,
    @Query('includeLocation', new DefaultValuePipe(false), ParseBoolPipe)
    includeLocation: boolean,
  ): Promise<HomeAssistantResponse> {
    const [lastSync, premiumUntil] = await Promise.all([
      this.logsService.lastSync(akey),
      this.premiumService.getExpiryDate(akey),
    ]);
    // Whitelist free fields: never serialize the complete stored document here.
    const data: HomeAssistantResponse['data'] = {
      soc: lastSync.socDisplay ?? lastSync.socBMS ?? null,
      timestamp: lastSync.timestamp,
      updatedAt: lastSync.updatedAt,
    };
    const premium = premiumUntil != null && premiumUntil.getTime() > Date.now();
    if (premium) {
      const fields = includeLocation
        ? [...PREMIUM_FIELDS, ...LOCATION_FIELDS]
        : PREMIUM_FIELDS;
      for (const field of fields) {
        if (lastSync[field] != null) data[field] = lastSync[field] as never;
      }
    }
    return {
      premium,
      premiumUntil: premium ? premiumUntil.toISOString() : null,
      data,
    };
  }
}
