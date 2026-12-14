import {
  Controller,
  Delete,
  Get,
  Post,
  Body,
  Query,
  Param,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags, ApiOperation, ApiQuery, ApiConsumes } from '@nestjs/swagger';
import { MessagesService } from './messages.service';
import { TranscriptionService } from './transcription.service';
import { UploadsService } from './uploads.service';
import { MediaResolverService } from './media-resolver.service';
import { SendMessageDto } from './dto/send-message.dto';
import { CreateNoteDto } from './dto/create-note.dto';
import { ForwardMessageDto } from './dto/forward-message.dto';
import { JwtAuthGuard, OrgGuard, RolesGuard } from '../../../common/guards';
import {
  CurrentUser,
  CurrentOrg,
  CurrentChannelAccess,
} from '../../../common/decorators';
import type { ChannelAccess } from '../../iam/channel-access/channel-access.service';

import { UndecryptableRecoveryService } from '../pipeline/undecryptable-recovery.service';
@ApiTags('Messages')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, OrgGuard, RolesGuard)
@Controller('messages')
export class MessagesController {
  constructor(
    private readonly service: MessagesService,
    private readonly transcription: TranscriptionService,
    private readonly uploads: UploadsService,
    private readonly mediaResolver: MediaResolverService,
    private readonly undecryptable: UndecryptableRecoveryService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Send a message (enqueues for delivery)' })
  send(
    @Body() dto: SendMessageDto,
    @CurrentUser('id') userId: string,
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
  ) {
    return this.service.send(dto, userId, orgId, access);
  }

  @Post('notes')
  @ApiOperation({ summary: 'Nota interna na conversa (o cliente não recebe)' })
  createNote(
    @Body() dto: CreateNoteDto,
    @CurrentUser('id') userId: string,
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
  ) {
    return this.service.createNote(dto.conversationId, dto.text, userId, orgId, access);
  }

  @Post(':id/forward')
  @ApiOperation({ summary: 'Forward a message (text/media) to another conversation' })
  forward(
    @Param('id') id: string,
    @Body() dto: ForwardMessageDto,
    @CurrentUser('id') userId: string,
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
  ) {
    return this.service.forward(id, dto.conversationId, userId, orgId, access);
  }

  @Post('uploads/audio')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: UploadsService.MAX_AUDIO_BYTES },
    }),
  )
  @ApiOperation({ summary: 'Upload an audio file; returns public URL.' })
  @ApiConsumes('multipart/form-data')
  async uploadAudio(
    @UploadedFile()
    file?: { buffer: Buffer; mimetype: string; originalname?: string },
  ) {
    if (!file) throw new BadRequestException('file is required');
    return this.uploads.saveAudio({
      buffer: file.buffer,
      mimetype: file.mimetype,
      originalname: file.originalname,
    });
  }

  @Post('uploads/media')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: UploadsService.MAX_MEDIA_BYTES },
    }),
  )
  @ApiOperation({
    summary:
      'Upload an image/video/document attachment; returns public URL.',
  })
  @ApiConsumes('multipart/form-data')
  async uploadMedia(
    @UploadedFile()
    file?: { buffer: Buffer; mimetype: string; originalname?: string },
  ) {
    if (!file) throw new BadRequestException('file is required');
    return this.uploads.saveMedia({
      buffer: file.buffer,
      mimetype: file.mimetype,
      originalname: file.originalname,
    });
  }

  @Get(':id/media')
  @ApiOperation({
    summary:
      'Resolve a playable media URL for an inbound message. Cached after first call.',
  })
  async getMedia(
    @Param('id') id: string,
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
  ) {
    return this.mediaResolver.resolve(id, orgId, access);
  }

  @Post(':id/reload')
  @ApiOperation({
    summary:
      'Pede ao celular uma nova cópia de uma mensagem que chegou sem abrir (Zappfy).',
  })
  reload(
    @Param('id') id: string,
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
  ) {
    return this.undecryptable.reloadForUser(id, orgId, access);
  }

  @Post(':id/transcribe')
  @ApiOperation({
    summary:
      'Transcribe an audio message via Whisper. Cached in metadata.transcription.',
  })
  transcribe(
    @Param('id') id: string,
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
    @Query('force') force?: string,
  ) {
    return this.transcription.transcribe(id, orgId, {
      force: force === 'true' || force === '1',
      access,
    });
  }

  @Delete(':id')
  @ApiOperation({
    summary:
      'Deletar mensagem pra todos. Tenta propagar pro provider — Zappfy suporta (some no app do cliente), Meta WA Cloud e Instagram não suportam (some só no Chat BullQ).',
  })
  revoke(
    @Param('id') id: string,
    @CurrentOrg('id') orgId: string,
    @CurrentUser('id') userId: string,
    @CurrentChannelAccess() access: ChannelAccess,
  ) {
    return this.service.revokeForEveryone(id, orgId, userId, access);
  }

  @Get()
  @ApiOperation({ summary: 'List messages of a conversation (paginated)' })
  @ApiQuery({ name: 'conversationId', required: true })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'types', required: false, description: 'Filtra por tipo, ex: IMAGE,VIDEO,DOCUMENT (aba Arquivos e mídias)' })
  @ApiQuery({ name: 'q', required: false, description: 'Busca no texto/legenda/nome do arquivo (Buscar na conversa)' })
  findByConversation(
    @Query('conversationId') conversationId: string,
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('types') types?: string,
    @Query('q') q?: string,
  ) {
    return this.service.findByConversation(
      conversationId,
      orgId,
      Math.max(parseInt(page || '1', 10) || 1, 1),
      Math.min(Math.max(parseInt(limit || '50', 10) || 50, 1), 200),
      access,
      { types: types?.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean), q: q?.trim() || undefined },
    );
  }
}
