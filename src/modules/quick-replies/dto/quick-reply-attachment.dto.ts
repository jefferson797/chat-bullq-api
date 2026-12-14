import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, IsUrl, MaxLength, Min } from 'class-validator';

/** Anexo de resposta rápida (já enviado via /messages/uploads/media). */
export class QuickReplyAttachmentDto {
  @ApiProperty({ enum: ['IMAGE', 'VIDEO', 'DOCUMENT'] })
  @IsIn(['IMAGE', 'VIDEO', 'DOCUMENT'])
  type: 'IMAGE' | 'VIDEO' | 'DOCUMENT';

  @ApiProperty()
  @IsUrl({ require_tld: false, require_protocol: true })
  url: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  mimeType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  fileName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  size?: number;
}
