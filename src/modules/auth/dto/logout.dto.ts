import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class LogoutDto {
  @ApiPropertyOptional({
    description: 'Push token of this device. When given, the device stops receiving push notifications.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  deviceToken?: string;
}
