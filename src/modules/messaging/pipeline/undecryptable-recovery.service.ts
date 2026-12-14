import { InjectQueue } from '@nestjs/bullmq';
import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ChannelType } from '@prisma/client';
import { Queue } from 'bullmq';
import { PrismaService } from '../../../database/prisma.service';
import { ZappfyHttpClient } from '../../channel-hub/adapters/zappfy/zappfy.http-client';
import {
  ChannelAccessService,
  type ChannelAccess,
} from '../../iam/channel-access/channel-access.service';
import {
  UNDECRYPTABLE_RETRY_DELAYS_MS,
  isUndecryptableMeta,
} from '../../../common/utils/undecryptable.util';

export const RELOAD_UNDECRYPTABLE_JOB = 'reload-undecryptable';

export interface ReloadUndecryptableJob {
  messageId: string;
  attempt: number;
}

export type ReloadResult =
  | 'requested'
  | 'already_recovered'
  | 'not_found'
  | 'unsupported_channel'
  | 'expired'
  | 'failed';

/**
 * Recupera mensagens que chegaram "sem abrir" do WhatsApp.
 *
 * Pede ao celular conectado uma nova cópia (`POST /message/reload` da Uazapi).
 * Se o celular tiver, a cópia chega pelo webhook normal com o MESMO messageid
 * e o pipeline de entrada substitui o aviso pelo conteúdo real. A Uazapi só
 * guarda a mensagem por ~7 dias — depois disso a resposta é 404 e paramos.
 */
@Injectable()
export class UndecryptableRecoveryService {
  private readonly logger = new Logger(UndecryptableRecoveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly zappfy: ZappfyHttpClient,
    private readonly channelAccess: ChannelAccessService,
    @InjectQueue('inbound-messages') private readonly queue: Queue,
  ) {}

  async schedule(messageId: string, attempt = 0): Promise<void> {
    const delay = UNDECRYPTABLE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    await this.queue.add(
      RELOAD_UNDECRYPTABLE_JOB,
      { messageId, attempt } satisfies ReloadUndecryptableJob,
      {
        delay,
        jobId: `undec-${messageId}-${attempt}`,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  }

  async handleJob(data: ReloadUndecryptableJob): Promise<ReloadResult> {
    const result = await this.requestReload(data.messageId);
    if (result === 'requested' || result === 'failed') {
      await this.schedule(data.messageId, data.attempt + 1);
    }
    return result;
  }

  /** Botão "Tentar de novo" na bolha — pedido manual do atendente. */
  async reloadForUser(messageId: string, orgId: string, access: ChannelAccess = 'ALL') {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { conversation: { select: { organizationId: true, channelId: true } } },
    });
    if (!message) throw new NotFoundException('Mensagem não encontrada');
    if (message.conversation.organizationId !== orgId) throw new ForbiddenException();
    this.channelAccess.assertChannelAccess(access, message.conversation.channelId);
    return { result: await this.requestReload(messageId) };
  }

  async requestReload(messageId: string): Promise<ReloadResult> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      include: { conversation: { include: { channel: true } } },
    });
    if (!message || !message.externalId) return 'not_found';
    if (!isUndecryptableMeta(message.metadata)) return 'already_recovered';
    const channel = message.conversation?.channel;
    if (!channel || channel.type !== ChannelType.WHATSAPP_ZAPPFY) {
      return 'unsupported_channel';
    }

    const meta = (message.metadata ?? {}) as Record<string, any>;
    const bump = async (extra: Record<string, any>) => {
      await this.prisma.message.update({
        where: { id: message.id },
        data: {
          metadata: {
            ...meta,
            reloadAttempts: (meta.reloadAttempts ?? 0) + 1,
            lastReloadAt: new Date().toISOString(),
            ...extra,
          },
        },
      });
    };

    try {
      await this.zappfy.sendRequest(channel, '/message/reload', {
        messageid: message.externalId,
      });
      await bump({});
      return 'requested';
    } catch (err: any) {
      if (err?.response?.status === 404) {
        // Saiu da janela de ~7 dias da Uazapi: não há mais como pedir.
        await bump({ reloadExpired: true });
        return 'expired';
      }
      this.logger.warn(
        `reload falhou msg=${message.id}: ${err?.response?.data?.error || err?.message || err}`,
      );
      await bump({});
      return 'failed';
    }
  }
}
