import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConflictResponse,
  ApiOkResponse,
  ApiProperty,
  ApiSecurity,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AuthGuard } from '../account/account.guard';
import {
  InstallationInput,
  InstallationsService,
} from './delivery/installations.service';
import { Platform } from './delivery/notification.models';

class InstallationRequest {
  @ApiProperty({ maxLength: 4096 })
  token: string;

  @ApiProperty({ enum: ['android', 'ios'] })
  platform: Platform;

  @ApiProperty()
  enabled: boolean;
}

class InstallationResponse {
  @ApiProperty({ format: 'uuid' })
  installationId: string;

  @ApiProperty({ enum: ['android', 'ios'] })
  platform: Platform;

  @ApiProperty()
  enabled: boolean;
}

function installationInput(body: unknown): InstallationInput {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).some(
      (key) => !['token', 'platform', 'enabled'].includes(key),
    )
  ) {
    throw new BadRequestException('Invalid push installation');
  }
  const { token, platform, enabled } = body as Partial<InstallationInput>;
  if (
    typeof token !== 'string' ||
    token.trim().length === 0 ||
    token.length > 4096 ||
    (platform !== 'android' && platform !== 'ios') ||
    typeof enabled !== 'boolean'
  ) {
    throw new BadRequestException('Invalid push installation');
  }
  return { token, platform, enabled };
}

@Controller('notifications/:akey/installations')
@UseGuards(AuthGuard)
@ApiSecurity('custom-auth')
@ApiTags('Notifications')
export class InstallationsController {
  constructor(private readonly installations: InstallationsService) {}

  @Put(':installationId')
  @ApiBody({ type: InstallationRequest })
  @ApiOkResponse({ type: InstallationResponse })
  @ApiConflictResponse()
  @ApiServiceUnavailableResponse()
  put(
    @Param('akey') akey: string,
    @Param('installationId', new ParseUUIDPipe()) installationId: string,
    @Body() body: unknown,
  ) {
    return this.installations.put(
      akey,
      installationId.toLowerCase(),
      installationInput(body),
    );
  }

  @Delete(':installationId')
  @HttpCode(204)
  async remove(
    @Param('akey') akey: string,
    @Param('installationId', new ParseUUIDPipe()) installationId: string,
  ) {
    await this.installations.remove(akey, installationId.toLowerCase());
  }
}
