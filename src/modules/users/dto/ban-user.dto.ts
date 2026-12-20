import { IsString, IsNotEmpty } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class BanUserDto {
    @ApiProperty({
        description: 'Reason for banning the user',
        example: 'Violation of community guidelines - repeated harassment',
    })
    @IsString()
    @IsNotEmpty()
    reason: string;
}