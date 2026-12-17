import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CertificateShareService } from './certificate-share.service';

@ApiTags('certificates')
@Controller('certificates')
export class CertificateShareController {
  constructor(
    private readonly certificateShareService: CertificateShareService,
  ) {}

  @Post(':id/share')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Generate or refresh a public share link for an earned certificate',
    description:
      'Creates a share link the first time it is called. ' +
      'If the previous link was revoked, issues a fresh token (the revoked token ' +
      'remains invalid). Idempotent when no revocation has occurred.',
  })
  generate(
    @Param('id') certificateId: string,
    @CurrentUser('id') studentId: string,
  ) {
    return this.certificateShareService.generateShareLink(
      certificateId,
      studentId,
    );
  }

  @Delete(':id/share')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Revoke the active public share link for a certificate',
    description:
      'Disables the current share token so that anyone who visits the old ' +
      'URL receives a 404. The student can generate a fresh link at any time ' +
      'via POST /certificates/:id/share.',
  })
  @ApiOkResponse({ description: 'Share link revoked.' })
  @ApiNotFoundResponse({ description: 'No active share link found.' })
  revoke(
    @Param('id') certificateId: string,
    @CurrentUser('id') studentId: string,
  ) {
    return this.certificateShareService.revokeShareLink(
      certificateId,
      studentId,
    );
  }

  @Get('share/:token/metadata')
  @ApiOperation({ summary: 'Get public certificate share metadata' })
  metadata(@Param('token') token: string) {
    return this.certificateShareService.getShareMetadata(token);
  }

  @Get('share/:token')
  @ApiProduces('text/html')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'View a shared certificate with Open Graph metadata' })
  async view(@Param('token') token: string) {
    const { html } = await this.certificateShareService.renderSharePage(token);
    return new StreamableFile(Buffer.from(html));
  }
}
