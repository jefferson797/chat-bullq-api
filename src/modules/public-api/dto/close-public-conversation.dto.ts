import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ClosePublicConversationDto {
  @ApiProperty({ description: 'ID do contato (Contact.id) cujas conversas em aberto serão encerradas' })
  @IsString()
  contactId: string;

  @ApiPropertyOptional({
    description: 'Minutos até mandar a pesquisa de satisfação (sempre em horário comercial). Padrão 0.',
    minimum: 0,
    maximum: 4320,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(4320)
  surveyDelayMinutes?: number;

  @ApiPropertyOptional({ description: 'Motivo (fica no histórico da conversa)', maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reason?: string;
}
