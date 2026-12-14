import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class CreateNoteDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  conversationId: string;

  @ApiProperty({ description: 'Texto da nota interna (o cliente NÃO recebe)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  text: string;
}
