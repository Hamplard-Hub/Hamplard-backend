import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
import { CursorPaginationQueryDto } from '../../../common/dto/cursor-pagination.dto';
import { ToOptionalBool } from '../../../common/pipes/parse-optional-bool';

export class QueryNotificationsDto extends CursorPaginationQueryDto {
  @ApiPropertyOptional({ description: 'Only return unread notifications ("true"/"false"/"1"/"0")' })
  @IsOptional()
  @ToOptionalBool()
  @IsBoolean()
  unreadOnly?: boolean;

  @CursorField()
  cursor?: string;
}
