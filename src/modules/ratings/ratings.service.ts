import { Injectable, BadRequestException, NotFoundException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  ConversationStatus,
  MessageContentType,
  MessageDirection,
  MessageStatus,
  Prisma,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import {
  cleanCsatAnswers,
  nextPoliteSendAt,
  readCsatConfig,
} from '../../common/utils/csat.util';

export const CSAT_QUEUE = 'csat-invites';
export const CSAT_SEND_JOB = 'send-csat-invite';

@Injectable()
export class RatingsService {
  private readonly logger = new Logger(RatingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @InjectQueue('outbound-messages') private readonly outboundQueue: Queue,
    @InjectQueue(CSAT_QUEUE) private readonly csatQueue: Queue,
  ) {}

  /**
   * Pede a avaliação de uma conversa encerrada.
   * - Só quando alguém atendeu (tem vendedor responsável).
   * - No máximo UMA pesquisa por cliente a cada `cooldownDays` (padrão 60): quem compra
   *   toda semana não recebe pesquisa toda semana (cansa e gera denúncia no WhatsApp).
   * - `delayMs`: espera antes de mandar (ex.: encerrada na saída do pedido — pergunta
   *   depois que o cliente recebeu). O envio cai sempre em horário comercial.
   * Se a conversa for reaberta antes do envio, o convite não sai (e sai no próximo
   * encerramento, se ainda couber no limite).
   */
  async requestRating(conversationId: string, opts: { delayMs?: number } = {}) {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        organizationId: true,
        assignedToId: true,
        contactId: true,
        isGroup: true,
        organization: { select: { settings: true } },
      },
    });
    if (!conv || conv.isGroup) return null;
    if (!conv.assignedToId) return null; // ninguém atendeu — não pede nota

    const existing = await this.prisma.conversationRating.findUnique({ where: { conversationId } });
    if (existing && (existing.respondedAt || existing.inviteSentAt)) return existing;

    const { cooldownDays } = readCsatConfig(conv.organization?.settings);
    if (cooldownDays > 0) {
      const recente = await this.prisma.conversationRating.findFirst({
        where: {
          inviteSentAt: { gte: new Date(Date.now() - cooldownDays * 86_400_000) },
          conversation: { contactId: conv.contactId, organizationId: conv.organizationId },
        },
        select: { id: true },
      });
      if (recente) {
        this.logger.log(`CSAT pulado conv=${conversationId}: cliente já recebeu pesquisa nos últimos ${cooldownDays} dias`);
        return existing ?? null;
      }
    }

    const rating =
      existing ??
      (await this.prisma.conversationRating.create({
        data: {
          conversationId,
          organizationId: conv.organizationId,
          agentId: conv.assignedToId,
          score: 0,
          token: randomBytes(24).toString('hex'),
        },
      }));

    const quando = nextPoliteSendAt(new Date(Date.now() + Math.max(0, opts.delayMs ?? 0)));
    const delay = Math.max(0, quando.getTime() - Date.now());
    await this.csatQueue.add(
      CSAT_SEND_JOB,
      { ratingId: rating.id },
      {
        delay,
        jobId: `csat-${rating.id}-${quando.getTime()}`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: true,
        removeOnFail: false,
      },
    );
    this.logger.log(`CSAT agendado conv=${conversationId} para ${quando.toISOString()}`);
    return rating;
  }

  /**
   * Manda o link de avaliação (página pública /avaliar/:token). Chamado pela fila
   * na hora marcada. Confere o estado ATUAL: conversa ainda encerrada, convite ainda
   * não enviado, canal WhatsApp ativo com vínculo do contato.
   */
  async sendInvite(ratingId: string): Promise<'sent' | 'skipped'> {
    const rating = await this.prisma.conversationRating.findUnique({
      where: { id: ratingId },
      include: {
        conversation: {
          select: {
            id: true,
            status: true,
            channelId: true,
            contactId: true,
            channel: { select: { type: true, isActive: true, deletedAt: true } },
            organization: { select: { settings: true } },
          },
        },
      },
    });
    if (!rating || rating.inviteSentAt || rating.respondedAt) return 'skipped';
    const conv = rating.conversation;
    if (conv.status !== ConversationStatus.CLOSED) return 'skipped'; // cliente voltou a conversar
    if (
      !conv.channel ||
      !conv.channel.type?.startsWith('WHATSAPP') ||
      !conv.channel.isActive ||
      conv.channel.deletedAt
    ) {
      return 'skipped';
    }

    const binding = await this.prisma.contactChannel.findFirst({
      where: { contactId: conv.contactId, channelId: conv.channelId },
      select: { externalId: true },
    });
    if (!binding) return 'skipped';

    // Página da pesquisa: a da empresa (settings.csat.pageUrl, ex.: exatek.com.br) ou a padrão do Conversas.
    const { pageUrl } = readCsatConfig(conv.organization?.settings);
    const webUrl = (
      this.config.get<string>('WEB_URL') ||
      this.config.get<string>('CORS_ORIGIN') ||
      ''
    ).replace(/\/+$/, '');
    if (!pageUrl && !webUrl) {
      this.logger.warn('WEB_URL/CORS_ORIGIN não setado — pulando convite CSAT');
      return 'skipped';
    }
    const link = pageUrl ? pageUrl.split('{token}').join(rating.token) : `${webUrl}/avaliar/${rating.token}`;
    const text =
      `Seu atendimento foi encerrado 🙌\n\n` +
      `Sua opinião vale muito pra gente! De 1 a 5, como você avalia o atendimento que recebeu? ` +
      `É rapidinho:\n${link}`;

    // Marca ANTES de enfileirar: retry da fila nunca manda o convite duas vezes.
    const marcado = await this.prisma.conversationRating.updateMany({
      where: { id: rating.id, inviteSentAt: null },
      data: { inviteSentAt: new Date() },
    });
    if (marcado.count === 0) return 'skipped';

    const message = await this.prisma.message.create({
      data: {
        conversationId: conv.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageContentType.TEXT,
        content: { text },
        status: MessageStatus.QUEUED,
        senderId: null, // envio do sistema
        metadata: { source: 'csat' },
      },
    });

    await this.prisma.conversation.update({
      where: { id: conv.id },
      data: { lastMessageAt: new Date() },
    });

    await this.outboundQueue.add(
      'send-outbound',
      {
        messageId: message.id,
        channelId: conv.channelId,
        contactExternalId: binding.externalId,
        message: { type: 'TEXT', content: { text } },
      },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: false,
      },
    );

    this.logger.log(`CSAT invite queued: msg=${message.id} conv=${conv.id}`);
    return 'sent';
  }

  /**
   * Convite da pesquisa saiu nesta conversa há menos de `horas`? Usado para não
   * reabrir a conversa quando o cliente só responde "obrigado" ao convite.
   */
  async inviteSentRecently(conversationId: string, horas = 48): Promise<boolean> {
    const r = await this.prisma.conversationRating.findUnique({
      where: { conversationId },
      select: { inviteSentAt: true },
    });
    return !!r?.inviteSentAt && Date.now() - r.inviteSentAt.getTime() < horas * 3_600_000;
  }

  /** Cliente respondeu a nota direto no WhatsApp ("5"): grava, se a pesquisa ainda está aberta. */
  async scoreFromReply(conversationId: string, score: number): Promise<boolean> {
    if (!Number.isInteger(score) || score < 1 || score > 5) return false;
    const r = await this.prisma.conversationRating.updateMany({
      where: { conversationId, respondedAt: null, inviteSentAt: { not: null } },
      data: { score, respondedAt: new Date(), comment: null },
    });
    return r.count > 0;
  }

  /** Marca da empresa pra página pública de avaliação (nome + logo). */
  async getBranding(token: string) {
    const rating = await this.prisma.conversationRating.findUnique({
      where: { token },
      select: { organizationId: true },
    });
    if (!rating) return { orgName: null, logoUrl: null, questions: [] };
    const org = await this.prisma.organization.findUnique({
      where: { id: rating.organizationId },
      select: { name: true, logoUrl: true, settings: true },
    });
    return {
      orgName: org?.name ?? null,
      logoUrl: org?.logoUrl ?? null,
      questions: readCsatConfig(org?.settings).questions,
    };
  }

  async submitByToken(token: string, score: number, comment?: string, answers?: unknown) {
    if (!Number.isInteger(score) || score < 1 || score > 5) {
      throw new BadRequestException('Score must be an integer between 1 and 5');
    }
    const rating = await this.prisma.conversationRating.findUnique({
      where: { token },
      include: {
        conversation: { select: { contactId: true, organization: { select: { settings: true } } } },
      },
    });
    if (!rating) throw new NotFoundException('Rating request not found');
    // Já respondeu pela página: não aceita de novo. Se a nota veio solta pelo WhatsApp
    // ("5"), a página ainda pode completar (perguntas + comentário).
    if (rating.respondedAt && rating.answers != null) throw new BadRequestException('Rating already submitted');
    if (rating.respondedAt && rating.comment) throw new BadRequestException('Rating already submitted');

    const { questions } = readCsatConfig(rating.conversation.organization?.settings);
    const limpas = cleanCsatAnswers(questions, answers);
    if (!limpas.ok) throw new BadRequestException(limpas.error);
    const temRespostas = Object.keys(limpas.value).length > 0;

    const saved = await this.prisma.conversationRating.update({
      where: { token },
      data: {
        score,
        comment,
        respondedAt: rating.respondedAt ?? new Date(),
        ...(temRespostas ? { answers: limpas.value as Prisma.InputJsonValue } : {}),
      },
      select: { id: true, score: true, respondedAt: true },
    });

    // "Conhecer o cliente": a última resposta também fica no contato (aparece no perfil).
    if (temRespostas) {
      const contato = await this.prisma.contact.findUnique({
        where: { id: rating.conversation.contactId },
        select: { metadata: true },
      });
      const meta = (contato?.metadata && typeof contato.metadata === 'object' ? contato.metadata : {}) as Record<string, any>;
      await this.prisma.contact
        .update({
          where: { id: rating.conversation.contactId },
          data: {
            metadata: {
              ...meta,
              pesquisa: { ...(meta.pesquisa ?? {}), ...limpas.value, respondidaEm: new Date().toISOString() },
            } as Prisma.InputJsonValue,
          },
        })
        .catch((err) => this.logger.warn(`Respostas da pesquisa no contato falharam: ${err?.message ?? err}`));
    }
    return saved;
  }

  async listForOrg(organizationId: string, limit = 50) {
    return this.prisma.conversationRating.findMany({
      where: { organizationId, respondedAt: { not: null } },
      orderBy: { respondedAt: 'desc' },
      take: limit,
      include: {
        conversation: {
          select: {
            id: true,
            contact: { select: { id: true, name: true } },
            assignedTo: { select: { id: true, name: true } },
          },
        },
      },
    });
  }
}
