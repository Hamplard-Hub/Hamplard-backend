import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { KycDocumentType } from '@prisma/client';

export class SubmitKycDto {
  @ApiProperty({
    enum: KycDocumentType,
    example: KycDocumentType.NATIONAL_ID,
    description: 'Type of identity document being submitted',
  })
  @IsEnum(KycDocumentType)
  documentType: KycDocumentType;

  @ApiProperty({
    required: false,
    maxLength: 1000,
    description:
      'Optional notes about the submission (e.g. document details). Persisted with the KYC submission.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}