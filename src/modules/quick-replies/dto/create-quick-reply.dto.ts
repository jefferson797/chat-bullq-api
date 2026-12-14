import { ArrayMaxSize, IsArray, IsOptional, IsString, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { QuickReplyAttachmentDto } from './quick-reply-attachment.dto';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateQuickReplyDto {
  @ApiProperty()
  @IsString()
  shortcut: string;

  @ApiProperty()
  @IsString()
  title: string;

  @ApiProperty()
  @IsString()
  content: string;

  @ApiPropertyOptional({ type: [QuickReplyAttachmentDto], description: 'Fotos/arquivos enviados junto (até 5)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => QuickReplyAttachmentDto)
  attachments?: QuickReplyAttachmentDto[];
}
