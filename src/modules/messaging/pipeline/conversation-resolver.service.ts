import { Injectable, Logger } from '@nestjs/common';
import { isCsatAck } from '../../../common/utils/csat.util';
import { ConversationStatus } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { IdempotencyService } from './idempotency.service';

export interface ResolvedConversation {
  conversationId: string;
  status: ConversationStatus;
  isNew: boolean;
  wasReopened: boolean;
  /**
   * A mensagem entrou numa conversa ENCERRADA sem reabrir: é só a resposta ao
   * convite da pesquisa ("obrigado", "5", 👍). Quem chama não deve disparar
   * robô, rodízio, timers nem respostas automáticas.
   */
  keptClosed?: boolean;
}

/** O que o resolvedor precisa saber da mensagem que chegou. */
export interface InboundHint {
  type?: string;
  text?: string | null;
  /** Mensagem NOSSA voltando pelo webhook (enviada do celular ou eco atrasado). */
  isEcho?: boolean;
}

const OPEN_STATES = [
  ConversationStatus.PENDING,
  ConversationStatus.OPEN,
  ConversationStatus.BOT,
  ConversationStatus.WAITING,
] as const;

@Injectable()
export class ConversationResolverService {
  private readonly logger = new Logger(ConversationResolverService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async resolve(
    organizationId: string,
    channelId: string,
    contactId: string,
    isGroup?: boolean,
    hint?: InboundHint,
  ): Promise<ResolvedConversation> {
    // Fast path without lock — most webhooks hit an already-open conversation.
    const fast = await this.findOpen(organizationId, channelId, contactId);
    if (fast) return this.touchOpen(fast, isGroup);

    // Need to create or reopen — serialise to prevent duplicate conversations.
    return this.idempotency.withLock(
      `conv:${channelId}:${contactId}`,
      async () => {
        const existing = await this.findOpen(organizationId, channelId, contactId);
        if (existing) return this.touchOpen(existing, isGroup);

        const lastClosed = await this.prisma.conversation.findFirst({
          where: {
            organizationId,
            channelId,
            contactId,
            status: ConversationStatus.CLOSED,
          },
          orderBy: { closedAt: 'desc' },
        });

        if (lastClosed) {
          const closedAt = lastClosed.closedAt || lastClosed.updatedAt;
          const hoursSinceClosed = (Date.now() - closedAt.getTime()) / (1000 * 60 * 60);
          if (hoursSinceClosed < 24) {
            // Resposta ao convite da pesquisa ("obrigado", "5", 👍): guarda a mensagem
            // na conversa encerrada, sem voltar para a caixa de entrada.
            // Eco de mensagem nossa nunca reabre: só o CLIENTE reabre a conversa.
            if (hint?.isEcho || (await this.isSurveyAck(lastClosed.id, hint))) {
              this.logger.log(
                `${hint?.isEcho ? 'Eco de mensagem nossa' : 'Resposta à pesquisa'}, conversa segue encerrada: ${lastClosed.id}`,
              );
              return {
                conversationId: lastClosed.id,
                status: ConversationStatus.CLOSED,
                isNew: false,
                wasReopened: false,
                keptClosed: true,
              };
            }
            // Volta com a MESMA vendedora (se ela ainda está ativa na empresa). Antes
            // voltava sem dono e caía no rodízio — o cliente trocava de vendedora no
            // meio do pedido.
            const dono = await this.activeOwner(lastClosed.assignedToId, organizationId);
            await this.prisma.conversation.update({
              where: { id: lastClosed.id },
              data: {
                status: ConversationStatus.PENDING,
                closedAt: null,
                assignedToId: dono,
              },
            });
            await this.prisma.conversationAuditLog.create({
              data: {
                conversationId: lastClosed.id,
                action: 'REOPENED',
                fromValue: ConversationStatus.CLOSED,
                toValue: ConversationStatus.PENDING,
                metadata: { trigger: 'new_inbound_message', keptOwner: !!dono },
              },
            });
            this.logger.log(`Conversation reopened: ${lastClosed.id}`);
            return {
              conversationId: lastClosed.id,
              status: ConversationStatus.PENDING,
              isNew: false,
              wasReopened: true,
            };
          }
        }

        const protocol = this.generateProtocol();
        const conversation = await this.prisma.conversation.create({
          data: {
            organizationId,
            channelId,
            contactId,
            status: ConversationStatus.PENDING,
            protocol,
            isGroup: isGroup || false,
          },
        });
        await this.prisma.conversationAuditLog.create({
          data: {
            conversationId: conversation.id,
            action: 'CREATED',
            toValue: ConversationStatus.PENDING,
          },
        });
        this.logger.log(
          `New conversation created: ${conversation.id} (protocol: ${protocol})`,
        );
        return {
          conversationId: conversation.id,
          status: ConversationStatus.PENDING,
          isNew: true,
          wasReopened: false,
        };
      },
    );
  }

  private async findOpen(
    organizationId: string,
    channelId: string,
    contactId: string,
  ) {
    return this.prisma.conversation.findFirst({
      where: {
        organizationId,
        channelId,
        contactId,
        status: { in: Array.from(OPEN_STATES) },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  private async touchOpen(
    openConversation: {
      id: string;
      status: ConversationStatus;
      isGroup: boolean;
    },
    isGroup?: boolean,
  ): Promise<ResolvedConversation> {
    if (isGroup && !openConversation.isGroup) {
      await this.prisma.conversation.update({
        where: { id: openConversation.id },
        data: { isGroup: true },
      });
    }

    if (openConversation.status === ConversationStatus.WAITING) {
      await this.prisma.conversation.update({
        where: { id: openConversation.id },
        data: { status: ConversationStatus.OPEN },
      });
      await this.prisma.conversationAuditLog.create({
        data: {
          conversationId: openConversation.id,
          action: 'STATUS_CHANGED',
          fromValue: ConversationStatus.WAITING,
          toValue: ConversationStatus.OPEN,
          metadata: { trigger: 'customer_replied' },
        },
      });
      return {
        conversationId: openConversation.id,
        status: ConversationStatus.OPEN,
        isNew: false,
        wasReopened: false,
      };
    }

    return {
      conversationId: openConversation.id,
      status: openConversation.status,
      isNew: false,
      wasReopened: false,
    };
  }

  private generateProtocol(): string {
    const now = new Date();
    const date = now.toISOString().slice(0, 10).replace(/-/g, '');
    const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
    return `${date}-${rand}`;
  }

  /** Mensagem curta de agradecimento/nota logo depois do convite da pesquisa. */
  private async isSurveyAck(conversationId: string, hint?: InboundHint): Promise<boolean> {
    if (!hint) return false;
    const reacao = hint.type === 'REACTION';
    if (!reacao && !(hint.type === 'TEXT' && isCsatAck(hint.text))) return false;
    const r = await this.prisma.conversationRating.findUnique({
      where: { conversationId },
      select: { inviteSentAt: true },
    });
    return !!r?.inviteSentAt && Date.now() - r.inviteSentAt.getTime() < 48 * 3_600_000;
  }

  /** O dono anterior, se ainda é usuário ativo da empresa; senão null (vai pro rodízio). */
  private async activeOwner(userId: string | null, organizationId: string): Promise<string | null> {
    if (!userId) return null;
    const m = await this.prisma.userOrganization.findFirst({
      where: { userId, organizationId, user: { isActive: true } },
      select: { userId: true },
    });
    return m?.userId ?? null;
  }
}
