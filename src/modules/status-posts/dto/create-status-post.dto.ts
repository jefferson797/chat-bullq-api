import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const STATUS_POST_TYPES = ['TEXT', 'IMAGE', 'VIDEO'] as const;
export type StatusPostType = (typeof STATUS_POST_TYPES)[number];

/** Fontes aceitas pela Uazapi pra status de texto. */
export const STATUS_FONTS = [0, 1, 2, 6, 7, 8, 9, 10] as const;

export class CreateStatusPostDto {
  @ApiProperty({ description: 'Canal WhatsApp (Zappfy) que publica o status' })
  @IsString()
  channelId: string;

  @ApiProperty({ enum: STATUS_POST_TYPES })
  @IsIn(STATUS_POST_TYPES as unknown as string[])
  type: StatusPostType;

  @ApiPropertyOptional({ description: 'Texto do status (TEXT) ou legenda (IMAGE/VIDEO)' })
  @IsOptional()
  @IsString()
  @MaxLength(656)
  text?: string;

  @ApiPropertyOptional({ description: 'URL pública da mídia (de /messages/uploads/media)' })
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  mediaUrl?: string;

  @ApiPropertyOptional({ description: 'Cor de fundo 1-19 (só TEXT)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(19)
  backgroundColor?: number;

  @ApiPropertyOptional({ description: 'Fonte (só TEXT): 0,1,2,6,7,8,9,10' })
  @IsOptional()
  @IsIn(STATUS_FONTS as unknown as number[])
  font?: number;

  @ApiPropertyOptional({
    description:
      'Limite de contatos que recebem. A Uazapi relata bloqueio do WhatsApp em audiências muito grandes — comece pequeno.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5000)
  maxRecipients?: number;
}
