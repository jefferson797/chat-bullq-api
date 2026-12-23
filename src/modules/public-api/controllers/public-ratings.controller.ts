import { Controller, Get, NotFoundException, Param, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ApiKeyAuthGuard } from '../../../common/guards';
import { CurrentOrg } from '../../../common/decorators';
import { PrismaService } from '../../../database/prisma.service';

/**
 * Pesquisa de satisfação lida por sistema externo (ex.: a página da Exatek em
 * exatek.com.br/pesquisa/<token>, servida pelo ERP). O token é o do convite; a
 * nota de atendimento volta pelo POST público /ratings/public/:token.
 */
@ApiTags('Public API · Ratings')
@ApiSecurity('api-key')
@UseGuards(ApiKeyAuthGuard)
@Controller('public/ratings')
export class PublicRatingsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get(':token')
  @ApiOperation({ summary: 'Read a satisfaction survey (rating) by its invite token' })
  async get(@CurrentOrg('id') orgId: string, @Param('token') token: string) {
    if (!/^[a-f0-9]{32,64}$/.test(token)) throw new NotFoundException('Pesquisa não encontrada');
    const r = await this.prisma.conversationRating.findUnique({
      where: { token },
      include: {
        conversation: {
          select: {
            id: true,
            contactId: true,
            assignedTo: { select: { id: true, name: true } },
            contact: {
              select: { id: true, name: true, firstName: true, lastName: true, phone: true, company: true, email: true },
            },
          },
        },
      },
    });
    if (!r || r.organizationId !== orgId) throw new NotFoundException('Pesquisa não encontrada');
    return {
      token: r.token,
      conversationId: r.conversation.id,
      contactId: r.conversation.contactId,
      agent: r.conversation.assignedTo ?? null,
      contact: r.conversation.contact,
      requestedAt: r.requestedAt,
      inviteSentAt: r.inviteSentAt,
      respondedAt: r.respondedAt,
      score: r.respondedAt ? r.score : null,
      comment: r.comment,
    };
  }
}
