import { Body, Controller, NotFoundException, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ApiKeyAuthGuard } from '../../../common/guards';
import { CurrentOrg } from '../../../common/decorators';
import { PrismaService } from '../../../database/prisma.service';
import { ConversationsService } from '../../messaging/conversations/conversations.service';
import { ClosePublicConversationDto } from '../dto/close-public-conversation.dto';

/**
 * Encerrar conversa por sistema externo (ex.: Exatek ERP encerra quando o pedido
 * sai para o cliente). A pesquisa de satisfação segue as regras do Conversas:
 * no máximo uma por cliente no período, só se alguém atendeu, e não sai se o
 * cliente voltar a conversar antes.
 */
@ApiTags('Public API · Conversations')
@ApiSecurity('api-key')
@UseGuards(ApiKeyAuthGuard)
@Controller('public/conversations')
export class PublicConversationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
  ) {}

  @Post('close')
  @ApiOperation({ summary: 'Close the open conversations of a contact (system/automation)' })
  async close(@CurrentOrg('id') orgId: string, @Body() dto: ClosePublicConversationDto) {
    const contato = await this.prisma.contact.findFirst({
      where: { id: dto.contactId, organizationId: orgId },
      select: { id: true },
    });
    if (!contato) throw new NotFoundException('Contato não encontrado');
    return this.conversations.closeForContact(orgId, contato.id, {
      csatDelayMs: (dto.surveyDelayMinutes ?? 0) * 60_000,
      reason: dto.reason,
    });
  }
}
