import {
  BadRequestException,
  BadGatewayException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ChannelType } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { ZappfyHttpClient } from '../channel-hub/adapters/zappfy/zappfy.http-client';
import type { ChannelAccess } from '../iam/channel-access/channel-access.service';
import { CreateStatusPostDto } from './dto/create-status-post.dto';

/**
 * Stories (status do WhatsApp) publicados direto do Conversas.
 *
 * Só funciona em canal WHATSAPP_ZAPPFY: a Uazapi (por trás da Zappfy) tem
 * `POST /send/status`. A Cloud API oficial da Meta NÃO permite postar
 * status, então canal oficial é recusado com mensagem clara.
 *
 * O status só aparece pra quem tem o número salvo na agenda (regra do
 * WhatsApp). A Uazapi relata bloqueio imediato quando a audiência é muito
 * grande (~3.000 contatos), por isso `maxRecipients` tem um padrão de
 * segurança e a UI deixa ajustar.
 */
@Injectable()
export class StatusPostsService {
  static readonly DEFAULT_MAX_RECIPIENTS = 500;
  private readonly logger = new Logger(StatusPostsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly zappfy: ZappfyHttpClient,
  ) {}

  private assertAccess(channelId: string, access?: ChannelAccess) {
    if (access && access !== 'ALL' && !access.has(channelId)) {
      throw new NotFoundException('Canal não encontrado');
    }
  }

  /** Canais que podem publicar status (Zappfy, ativos, visíveis pro usuário). */
  async listChannels(orgId: string, access?: ChannelAccess) {
    const channels = await this.prisma.channel.findMany({
      where: { organizationId: orgId, type: ChannelType.WHATSAPP_ZAPPFY, deletedAt: null },
      select: { id: true, name: true, type: true },
      orderBy: { name: 'asc' },
    });
    return channels.filter((c) => !access || access === 'ALL' || access.has(c.id));
  }

  async list(orgId: string, access?: ChannelAccess, limit = 30) {
    const posts = (
      await this.prisma.statusPost.findMany({
        where: { organizationId: orgId },
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(limit, 1), 100),
        include: { channel: { select: { id: true, name: true } } },
      })
    ).filter((p) => !access || access === 'ALL' || access.has(p.channelId));

    // Respostas ao story: mensagens cujo replyTo aponta pro post (ligadas no
    // pipeline de entrada). Visualizações a Zappfy/Uazapi não repassa.
    const ids = posts.map((p) => p.id);
    const counts = ids.length
      ? await this.prisma.$queryRaw<{ id: string; n: number }[]>`
          SELECT metadata->'replyTo'->'story'->>'statusPostId' AS id, count(*)::int AS n
          FROM messages
          WHERE metadata->'replyTo'->'story'->>'statusPostId' = ANY(${ids})
          GROUP BY 1`
      : [];
    const byId = new Map(counts.map((c) => [c.id, c.n]));
    return posts.map((p) => ({ ...p, replyCount: byId.get(p.id) ?? 0 }));
  }

  async create(
    orgId: string,
    user: { id?: string; name?: string } | undefined,
    dto: CreateStatusPostDto,
    access?: ChannelAccess,
  ) {
    this.assertAccess(dto.channelId, access);
    const channel = await this.prisma.channel.findFirst({
      where: { id: dto.channelId, organizationId: orgId, deletedAt: null },
    });
    if (!channel) throw new NotFoundException('Canal não encontrado');
    if (channel.type !== ChannelType.WHATSAPP_ZAPPFY) {
      throw new BadRequestException(
        'Stories só funcionam em números conectados pela Zappfy. A API oficial do WhatsApp (Meta) não permite postar status.',
      );
    }

    const text = dto.text?.trim() || undefined;
    if (dto.type === 'TEXT' && !text) {
      throw new BadRequestException('Escreva o texto do story.');
    }
    if (dto.type !== 'TEXT' && !dto.mediaUrl) {
      throw new BadRequestException('Envie a foto ou o vídeo do story.');
    }

    const maxRecipients = dto.maxRecipients ?? StatusPostsService.DEFAULT_MAX_RECIPIENTS;
    const payload: Record<string, any> = {
      type: dto.type.toLowerCase(),
      max_recipients: maxRecipients,
    };
    if (text) payload.text = text;
    if (dto.type === 'TEXT') {
      payload.background_color = dto.backgroundColor ?? 19;
      payload.font = dto.font ?? 0;
    } else {
      payload.file = dto.mediaUrl;
    }

    const base = {
      organizationId: orgId,
      channelId: channel.id,
      createdByUserId: user?.id ?? null,
      createdByName: user?.name ?? null,
      type: dto.type,
      text: text ?? null,
      mediaUrl: dto.type === 'TEXT' ? null : (dto.mediaUrl ?? null),
      backgroundColor: dto.type === 'TEXT' ? (payload.background_color as number) : null,
      font: dto.type === 'TEXT' ? (payload.font as number) : null,
      maxRecipients,
    };

    try {
      const response = await this.zappfy.sendRequest(channel, '/send/status', payload);
      const rawId =
        response?.messageid || response?.Id || response?.id || response?.key?.id || null;
      // `Id` pode vir como `<owner>:<msgid>`; respostas ao story citam só o msgid.
      const externalId = rawId ? String(rawId).split(':').pop()! : null;
      const d = response?.debug ?? {};
      const sendInfo = {
        privacyType: d.status_privacy_type ?? null,
        audienceCount: d.audience_recipient_count ?? null,
        selectedCount: d.selected_recipient_count ?? null,
        contactsInStore: d.total_contacts_in_store ?? null,
        partialSend: d.partial_send ?? null,
        privacyFallback: d.used_default_privacy_fallback ?? null,
        privacyError: d.privacy_lookup_error ?? null,
      };
      const post = await this.prisma.statusPost.create({
        data: { ...base, status: 'SENT', externalId, sendInfo },
        include: { channel: { select: { id: true, name: true } } },
      });
      this.logger.log(`Status publicado org=${orgId} channel=${channel.id} post=${post.id}`);
      return post;
    } catch (err: any) {
      const reason =
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        err?.message ||
        'Falha ao publicar';
      await this.prisma.statusPost
        .create({ data: { ...base, status: 'FAILED', error: String(reason).slice(0, 500) } })
        .catch(() => undefined);
      throw new BadGatewayException(`O WhatsApp não aceitou o story: ${reason}`);
    }
  }
}
