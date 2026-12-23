import { Processor, WorkerHost, InjectQueue } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { PrismaService } from '../../../database/prisma.service';
import { IdempotencyService } from './idempotency.service';
import { ContactResolverService } from './contact-resolver.service';
import { ConversationResolverService } from './conversation-resolver.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { NormalizedInboundMessage, StatusUpdate } from '../../channel-hub/ports/types';
import { InstagramContactEnricherService } from '../../channel-hub/adapters/instagram/instagram-contact-enricher.service';
import { ZappfyContactEnricherService } from '../../channel-hub/adapters/zappfy/zappfy-contact-enricher.service';
import { WebhookEventsService } from '../../channel-hub/webhook-events.service';
import { AgentRouterService } from '../../ai-agents/router/agent-router.service';
import { AiAgentRunnerService } from '../../ai-agents/runner/agent-runner.service';
import { TranscriptionService } from '../messages/transcription.service';
import { OutboxService } from '../../automations/outbox/outbox.service';
import { WatchdogService } from '../../routing/watchdog/watchdog.service';
import { SlaService } from '../../routing/sla/sla.service';
import { AutoRepliesService } from '../../auto-replies/auto-replies.service';
import { AutoAssignService } from './auto-assign.service';
import { buildReplyPreviewText } from '../../../common/utils/reply-preview.util';
import { isUndecryptableMeta } from '../../../common/utils/undecryptable.util';
import { csatScoreFromText } from '../../../common/utils/csat.util';
import { RatingsService } from '../../ratings/ratings.service';
import {
  RELOAD_UNDECRYPTABLE_JOB,
  ReloadUndecryptableJob,
  UndecryptableRecoveryService,
} from './undecryptable-recovery.service';
import {
  AutomationTrigger,
  ChannelType,
  MessageDirection,
  MessageContentType as PrismaContentType,
  MessageStatus,
  ConversationStatus,
  Prisma,
} from '@prisma/client';

interface InboundJobData {
  channelId: string;
  organizationId: string;
  webhookEventId?: string;
  message: NormalizedInboundMessage;
}

interface StatusJobData {
  channelId: string;
  organizationId?: string;
  webhookEventId?: string;
  status: StatusUpdate;
}

/**
 * Debounce window before firing the agent run. Two reasons we wait:
 * 1) Customers usually send 2-3 messages in a row — without this, every
 *    short message triggers a separate run, racing each other.
 * 2) External flows (ManyChat, n8n, Zapier) often own the first reply on
 *    a new conversation. If our agent answers in <1s the customer sees
 *    two replies fighting for attention. The longer wait gives them room.
 *
 * Each new inbound message on the same conversation resets the timer —
 * we only run the agent once per "burst". 10s covers slower typists who
 * pause mid-thought (3s and 8s both let those bursts slip through and
 * generate two answers fighting each other). Combined with the 1-reply-
 * per-run guard in agent-runner, this is defense in depth: debounce
 * collapses the burst, the runner guarantees a single outbound bubble.
 */
const AGENT_DEBOUNCE_MS = 10_000;

/**
 * Message types that should NEVER trigger an agent run. REACTION (the
 * thumbs-up etc) and SYSTEM events have no actionable content — making
 * the LLM "respond" to a 👍 produces narrator-mode garbage like
 * "[A mensagem do cliente é apenas um emoji de confirmação...]".
 */
const NON_TRIGGERING_MESSAGE_TYPES: PrismaContentType[] = [
  PrismaContentType.REACTION,
  PrismaContentType.SYSTEM,
];

@Processor('inbound-messages', { concurrency: 10 })
export class InboundMessageProcessor extends WorkerHost {
  private readonly logger = new Logger(InboundMessageProcessor.name);

  /** In-memory debounce timers keyed by conversationId. Lost on restart by
   *  design — a restart means we'd rather reply once late than not at all. */
  private readonly pendingRuns = new Map<string, NodeJS.Timeout>();

  /** Conversations with an agent run currently in flight. While set, new
   *  inbound messages just flag {@link followupNeeded} instead of starting
   *  a parallel run — when the in-flight run finishes, we re-check and
   *  schedule one more debounced run if the customer kept typing. */
  private readonly running = new Set<string>();
  private readonly followupNeeded = new Set<string>();

  /** Cursor de rodízio (round-robin) por org:setor, pro auto-assign. */

  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly contactResolver: ContactResolverService,
    private readonly conversationResolver: ConversationResolverService,
    private readonly realtimeGateway: RealtimeGateway,
    private readonly instagramEnricher: InstagramContactEnricherService,
    private readonly zappfyEnricher: ZappfyContactEnricherService,
    private readonly webhookEvents: WebhookEventsService,
    private readonly agentRouter: AgentRouterService,
    private readonly agentRunner: AiAgentRunnerService,
    private readonly transcription: TranscriptionService,
    private readonly outbox: OutboxService,
    private readonly watchdog: WatchdogService,
    private readonly sla: SlaService,
    private readonly autoReplies: AutoRepliesService,
    private readonly autoAssign: AutoAssignService,
    @InjectQueue('chatbot-processor') private readonly chatbotQueue: Queue,
    private readonly undecryptable: UndecryptableRecoveryService,
    private readonly ratings: RatingsService,
  ) {
    super();
  }

  async process(job: Job<InboundJobData | StatusJobData>): Promise<any> {
    if (job.name === 'process-status') {
      return this.processStatus(job.data as StatusJobData);
    }
    if (job.name === RELOAD_UNDECRYPTABLE_JOB) {
      return this.undecryptable.handleJob(job.data as unknown as ReloadUndecryptableJob);
    }

    const { channelId, organizationId, message, webhookEventId } =
      job.data as InboundJobData;

    try {
      // Atomic duplicate check: only the first worker proceeds.
      // A cópia recuperada de uma mensagem que não abriu chega com o MESMO
      // messageid — a versão "sem abrir" usa outra chave de claim pra não
      // bloquear a recuperação.
      const claimKey =
        message.undecryptable && message.externalMessageId
          ? `${message.externalMessageId}:undecryptable`
          : message.externalMessageId;
      let claimed = await this.idempotency.claimProcessing(claimKey, channelId);
      // Cópia recuperada de mensagem que entrou antes desta lógica existir
      // (claim gravado com a chave normal): deixa passar se a linha salva
      // ainda for a versão "sem abrir".
      if (!claimed && !message.undecryptable && message.externalMessageId) {
        const pending = await this.prisma.message.findFirst({
          where: {
            externalId: message.externalMessageId,
            conversation: { channelId },
            metadata: { path: ['undecryptable'], equals: true },
          },
          select: { id: true },
        });
        claimed = !!pending;
      }
      if (!claimed) {
        this.logger.debug(
          `Duplicate message skipped (claim): ${message.externalMessageId}`,
        );
        if (webhookEventId) await this.webhookEvents.markProcessed(webhookEventId);
        return { skipped: true, reason: 'duplicate_claim' };
      }

      const { contactId, isNew: isNewContact } =
        await this.contactResolver.resolve(organizationId, channelId, message);

      if (message.channelType === ChannelType.INSTAGRAM) {
        const [channel, contact] = await Promise.all([
          this.prisma.channel.findUnique({ where: { id: channelId } }),
          isNewContact
            ? Promise.resolve(null)
            : this.prisma.contact.findUnique({
                where: { id: contactId },
                select: { name: true, avatarUrl: true },
              }),
        ]);
        const needsEnrichment =
          isNewContact || !contact?.name || !contact?.avatarUrl;
        if (channel && needsEnrichment) {
          this.instagramEnricher
            .enrich(channel, message.externalContactId)
            .catch((err) =>
              this.logger.warn(`IG enrichment failed: ${err.message}`),
            );
        }
      }

      // WhatsApp via Zappfy: pull profile picture + name from /chat/find on
      // first contact. Lazy — only if avatarUrl is still null. Fire-and-
      // forget so the inbound pipeline never blocks on the enrichment.
      if (message.channelType === ChannelType.WHATSAPP_ZAPPFY) {
        const [channel, contact] = await Promise.all([
          this.prisma.channel.findUnique({ where: { id: channelId } }),
          isNewContact
            ? Promise.resolve(null)
            : this.prisma.contact.findUnique({
                where: { id: contactId },
                select: { avatarUrl: true },
              }),
        ]);
        if (channel && (isNewContact || !contact?.avatarUrl)) {
          this.zappfyEnricher
            .enrich(channel, message.externalContactId)
            .catch((err) =>
              this.logger.warn(`Zappfy enrichment failed: ${err.message}`),
            );
        }
      }

      const { conversationId, status, keptClosed } = await this.conversationResolver.resolve(
        organizationId,
        channelId,
        contactId,
        message.isGroup,
        {
          type: message.type,
          text: (message.content as any)?.text ?? null,
          isEcho: !!message.isEcho,
        },
      );

      const isEcho = !!message.isEcho;
      const direction = isEcho
        ? MessageDirection.OUTBOUND
        : MessageDirection.INBOUND;

      // Wrap the message persist + outbox emit + lastMessageAt in a single
      // TX so the automation engine can never observe a message that
      // doesn't exist in the DB. `isNew` lets us emit only on the FIRST
      // creation — webhook re-deliveries that hit the (conv,external)
      // unique find existing rows and skip the emit.
      const { message: savedMessage, isNew, recovered } = await this.prisma.$transaction(
        async (tx) => {
          const result = await this.upsertMessage(
            tx,
            conversationId,
            message,
            direction,
            isEcho,
          );
          await tx.conversation.update({
            where: { id: conversationId },
            data: { lastMessageAt: new Date() },
          });
          if (
            result.isNew &&
            direction === MessageDirection.INBOUND
          ) {
            const content = (message.content ?? {}) as Record<string, any>;
            const body =
              typeof content.text === 'string'
                ? content.text
                : typeof content.caption === 'string'
                  ? content.caption
                  : null;
            const hasAttachment =
              message.type === 'IMAGE' ||
              message.type === 'AUDIO' ||
              message.type === 'VIDEO' ||
              message.type === 'DOCUMENT' ||
              message.type === 'STICKER';
            await this.outbox.enqueue(
              tx,
              AutomationTrigger.MESSAGE_RECEIVED,
              {
                organizationId,
                contactId,
                conversationId,
                channelId,
                messageId: result.message.id,
                body,
                type: String(message.type),
                hasAttachment,
                isFromCustomer: true,
              },
            );
          }
          return result;
        },
      );

      this.realtimeGateway.emitToChannel(channelId, 'message:new', {
        message: savedMessage,
        conversationId,
        contactId,
      });
      this.realtimeGateway.emitToConversation(conversationId, 'message:new', {
        message: savedMessage,
      });

      // Conversões offline (Google Ads): a LP da Exatek anexa "ref:<gclid>" na
      // mensagem pré-preenchida do WhatsApp. Captura da 1ª inbound e guarda no
      // contato — o ERP casa com a venda e sobe a conversão real no Google.
      // Fire-and-forget: nunca pode derrubar o pipeline.
      if ((isNew || recovered) && !isEcho && direction === MessageDirection.INBOUND) {
        this.maybeCaptureAdsRef(contactId, message).catch((err) =>
          this.logger.warn(`Ads ref capture failed contact=${contactId}: ${err?.message ?? err}`),
        );
      }

      // Mensagem que não abriu: agenda os pedidos de cópia ao celular.
      if (isNew && message.undecryptable) {
        this.undecryptable.schedule(savedMessage.id).catch((err) =>
          this.logger.warn(`reload schedule falhou msg=${savedMessage.id}: ${err?.message ?? err}`),
        );
      }

      // Cópia recuperada: só troca o conteúdo da bolha (o emit acima já
      // atualizou a tela). Robô, IA, timers e rodízio já rodaram quando a
      // mensagem chegou — rodar de novo duplicaria resposta pro cliente.
      if (recovered) {
        this.logger.log(`Mensagem recuperada msg=${savedMessage.id} conv=${conversationId}`);
        if (webhookEventId) await this.webhookEvents.markProcessed(webhookEventId);
        return { messageId: savedMessage.id, conversationId, contactId, recovered: true };
      }

      // Resposta ao convite da pesquisa ("obrigado", "5", 👍) ou eco de mensagem
      // nossa numa conversa encerrada: a mensagem fica guardada nela, e a conversa
      // NÃO volta para a caixa — sem robô, rodízio, timers nem resposta automática.
      // Nota solta ("5", "nota 4") vira a avaliação, se a pesquisa ainda está aberta.
      if (keptClosed) {
        if (!isEcho) {
          const nota = csatScoreFromText((message.content as any)?.text);
          if (nota) {
            await this.ratings
              .scoreFromReply(conversationId, nota)
              .catch((err) => this.logger.warn(`nota pelo WhatsApp falhou conv=${conversationId}: ${err?.message ?? err}`));
          }
        }
        if (webhookEventId) await this.webhookEvents.markProcessed(webhookEventId);
        return { messageId: savedMessage.id, conversationId, contactId, conversationStatus: status };
      }

      // Cliente voltou a escrever numa conversa arquivada: desarquiva. Arquivar
      // é "guardar o que esfriou", não "parar de atender" — sem isto a mensagem
      // chega, fica invisível na caixa e ninguém responde. Só mensagem real do
      // cliente desarquiva (echo é a nossa própria mensagem voltando).
      if (!isEcho && direction === MessageDirection.INBOUND) {
        this.unarchiveOnInbound(conversationId).catch((err) =>
          this.logger.warn(`unarchive falhou conv=${conversationId}: ${err?.message ?? err}`),
        );
      }

      let routedToBot = false;
      if (
        !isEcho &&
        !message.isGroup &&
        (status === ConversationStatus.BOT ||
          status === ConversationStatus.PENDING)
      ) {
        const hasActiveBot = await this.shouldRouteToBot(
          channelId,
          conversationId,
          contactId,
          status,
          isNewContact,
        );
        if (hasActiveBot) {
          if (status === ConversationStatus.PENDING) {
            await this.prisma.conversation.update({
              where: { id: conversationId },
              data: { status: ConversationStatus.BOT },
            });
          }
          await this.chatbotQueue.add(
            'process-bot',
            {
              conversationId,
              channelId,
              contactExternalId: message.externalContactId,
              organizationId,
              messageText: (message.content as any)?.text || '',
            },
            {
              attempts: 3,
              backoff: { type: 'exponential', delay: 2000 },
              removeOnComplete: true,
              removeOnFail: false,
            },
          );
          routedToBot = true;
          this.logger.log(`Routed to chatbot: conv=${conversationId}`);
        }
      }

      this.logger.log(
        `Inbound processed: msg=${savedMessage.id} conv=${conversationId} contact=${contactId} type=${message.type} echo=${isEcho}`,
      );
      if (webhookEventId) await this.webhookEvents.markProcessed(webhookEventId);

      // Watchdog: cliente mandou mensagem nova → agenda timer pra detectar
      // se ninguém respondeu na janela. Echo (msg da gente que voltou via
      // webhook) não conta — essas vão pelo path OUTBOUND e cancelam.
      if (!isEcho && direction === MessageDirection.INBOUND) {
        this.watchdog.scheduleCheck(conversationId).catch((err) =>
          this.logger.warn(
            `Watchdog scheduleCheck failed for conv ${conversationId}: ${err?.message ?? err}`,
          ),
        );
        // SLA: arma os timers de 1ª resposta e resolução se o setor da
        // conversa tiver SLA configurado. Auto-guardado no service (no-op
        // sem SLA / já respondida / fechada) e idempotente pelo jobId.
        this.sla.scheduleFirstResponseTimer(conversationId, organizationId).catch((err) =>
          this.logger.warn(
            `SLA first-response schedule failed for conv ${conversationId}: ${err?.message ?? err}`,
          ),
        );
        this.sla.scheduleResolutionTimer(conversationId, organizationId).catch((err) =>
          this.logger.warn(
            `SLA resolution schedule failed for conv ${conversationId}: ${err?.message ?? err}`,
          ),
        );
        // Atribuição automática: manda o lead novo pra um vendedor (rodízio),
        // se ninguém pegou e a IA/bot não estão cuidando. Fire-and-forget.
        this.autoAssign.maybeAutoAssign(conversationId, organizationId, channelId).catch(
          (err) =>
            this.logger.warn(
              `auto-assign failed conv ${conversationId}: ${err?.message ?? err}`,
            ),
        );
      } else if (isEcho) {
        // Echo de msg nossa que finalmente voltou — cancela timer existente
        // (pode ter sido enviada por outro path que não passou pelo cancel).
        this.watchdog.cancelCheck(conversationId).catch(() => undefined);
      }

      // Fire-and-forget AI dispatch. Failures here MUST NOT take down the
      // inbound pipeline — they're logged and the conversation continues
      // working (the human always wins).
      //
      // For audio messages we transcribe first so the agent reads the text
      // instead of seeing "[audio]" and apologizing it can't listen. Cost
      // is ~$0.006/min — predictable and pays for itself the moment the
      // bot answers a single audio without bouncing the customer to text.
      if (!isEcho) {
        const dispatch = async () => {
          if (savedMessage.type === PrismaContentType.AUDIO) {
            try {
              await this.transcription.transcribe(savedMessage.id, organizationId);
            } catch (err: any) {
              this.logger.warn(
                `Auto-transcribe failed for ${savedMessage.id}: ${err?.message ?? err} — agent will see [audio] only`,
              );
            }
          }
          // Mensagens automáticas (saudação / almoço / fora de expediente).
          // O próprio serviço ignora quando a IA está ativa pro canal. Com o
          // chatbot conduzindo a conversa, ela também fica quieta — senão o
          // cliente recebe o menu e "fora do horário" no mesmo segundo.
          if (!routedToBot) {
            await this.autoReplies.maybeSend(conversationId, organizationId);
          }
          await this.tryAiAgent(conversationId, savedMessage.id);
        };
        dispatch().catch((err) =>
          this.logger.error(
            `AI dispatch failed for conv ${conversationId}: ${err?.message ?? err}`,
          ),
        );
      }

      return {
        messageId: savedMessage.id,
        conversationId,
        contactId,
        conversationStatus: status,
      };
    } catch (err: any) {
      this.logger.error(
        `Inbound failed (channel=${channelId} ext=${message.externalMessageId}): ${err.message}`,
        err.stack,
      );
      if (webhookEventId) {
        await this.webhookEvents.markFailed(webhookEventId, err.message);
      }
      // Release the claim so retries can try again — next attempt re-acquires.
      await this.idempotency
        .markProcessed(message.externalMessageId, channelId)
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Extrai o "ref:<gclid>" da mensagem (anexado pela LP no texto pré-preenchido
   * do wa.me) e grava em Contact.metadata.gclid. O PRIMEIRO clique vence —
   * é o que vale pra atribuição da venda no Google Ads.
   */
  private async maybeCaptureAdsRef(
    contactId: string,
    message: NormalizedInboundMessage,
  ): Promise<void> {
    const content = (message.content ?? {}) as Record<string, any>;
    const text =
      typeof content.text === 'string'
        ? content.text
        : typeof content.caption === 'string'
          ? content.caption
          : '';
    const m = /\bref:([A-Za-z0-9_-]{10,})/.exec(text);
    // Indicação de cliente: o link de indicação (exatek.com.br/i/CODIGO) abre o
    // WhatsApp com "(indicação CODIGO)" na mensagem. O ERP liga o indicado a quem
    // indicou quando ele compra. Mesma leitura/gravação do gclid: feitas separadas,
    // uma sobrescreveria a outra no metadata.
    const ind = /\(indica[çc][ãa]o\s+([A-Za-z2-9]{5,8})\)/i.exec(text);
    if (!m && !ind) return;
    const contact = await this.prisma.contact.findUnique({
      where: { id: contactId },
      select: { metadata: true },
    });
    if (!contact) return;
    const meta = (contact.metadata ?? {}) as Record<string, any>;
    const novo: Record<string, any> = {};
    if (m && !meta.gclid) novo.gclid = m[1]; // primeiro clique vence
    if (m && !meta.gclid) novo.gclidCapturedAt = new Date().toISOString();
    if (ind && !meta.indicacao) novo.indicacao = { codigo: ind[1].toUpperCase(), capturadoEm: new Date().toISOString() };
    if (!Object.keys(novo).length) return;
    await this.prisma.contact.update({
      where: { id: contactId },
      data: { metadata: { ...meta, ...novo } },
    });
    if (novo.gclid) this.logger.log(`Ads ref (gclid) capturado pro contato ${contactId}`);
    if (novo.indicacao) this.logger.log(`Indicação ${novo.indicacao.codigo} capturada pro contato ${contactId}`);
  }

  /**
   * Auto-atribui um lead novo a um vendedor do setor padrão, quando:
   *  - a conversa está SEM dono e não é grupo,
   *  - não está sendo tratada por bot (status BOT),
   *  - a IA não está ativa pro canal (senão ela responde),
   *  - existe pelo menos um vendedor ativo no setor padrão,
   *  - a regra do setor não é MANUAL (aí fica na fila pra pegar).
   * O vendedor é escolhido pela `distributionRule` do setor: RODÍZIO
   * (rotação) ou MENOS OCUPADO (menos conversas abertas). Atribui só o
   * vendedor (NÃO seta setor — triagem de setor é manual).
   */
  /**
   * Quando a mensagem responde outra (cliente segura uma foto no WhatsApp e
   * toca "Responder"), o provider só manda o ID externo da citada. A UI
   * precisa de preview/autor/ID interno pra desenhar a caixinha de citação,
   * então buscamos a original no histórico da conversa. Se não acharmos
   * (msg antiga, fora do histórico), marcamos `missing` pra UI mostrar
   * "respondeu a uma mensagem anterior" em vez de esconder a citação.
   */
  private async resolveReplyContext(
    tx: Prisma.TransactionClient,
    conversationId: string,
    message: NormalizedInboundMessage,
  ): Promise<any> {
    const rt = message.replyTo;
    if (!rt) return null;
    const base = safeJson(rt) ?? {};
    if (!rt.externalMessageId) return base;
    try {
      const original = await tx.message.findUnique({
        where: {
          uq_msg_conv_external: {
            conversationId,
            externalId: rt.externalMessageId,
          },
        },
        select: {
          id: true,
          type: true,
          content: true,
          direction: true,
          senderName: true,
          sender: { select: { name: true } },
          conversation: { select: { contact: { select: { name: true } } } },
        },
      });
      if (!original) {
        // Resposta a um story publicado pelo Conversas? O WhatsApp cita o ID
        // do status (que não é mensagem de conversa) — liga ao StatusPost pra
        // UI mostrar "Respondeu ao seu story" e contar respostas por story.
        const story = await tx.statusPost.findFirst({
          where: { externalId: rt.externalMessageId },
          select: { id: true, type: true, text: true, mediaUrl: true, backgroundColor: true },
        });
        if (story) {
          return {
            ...base,
            story: {
              kind: 'reply',
              source: 'whatsapp',
              statusPostId: story.id,
              type: story.type,
              text: story.text,
              url: story.type === 'IMAGE' ? story.mediaUrl : undefined,
              backgroundColor: story.backgroundColor,
            },
          };
        }
        return { ...base, missing: true };
      }
      return {
        ...base,
        messageId: original.id,
        type: original.type,
        previewText: buildReplyPreviewText(original.type, original.content),
        senderName:
          original.direction === 'INBOUND'
            ? (original.senderName ?? original.conversation?.contact?.name ?? 'Cliente')
            : (original.sender?.name ?? original.senderName ?? 'Você'),
      };
    } catch (err: any) {
      this.logger.warn(
        `replyTo lookup failed conv=${conversationId} ext=${rt.externalMessageId}: ${err?.message ?? err}`,
      );
      return base;
    }
  }

  /**
   * Persists an inbound message OR merges into an existing row created by the
   * outbound path (which wrote the row with externalId BEFORE we saw the echo).
   *
   * We rely on the `(conversationId, externalId)` unique constraint.
   */
  private async upsertMessage(
    tx: Prisma.TransactionClient,
    conversationId: string,
    message: NormalizedInboundMessage,
    direction: MessageDirection,
    isEcho: boolean,
  ): Promise<{ message: import('@prisma/client').Message; isNew: boolean; recovered?: boolean }> {
    const existing = message.externalMessageId
      ? await tx.message.findUnique({
          where: {
            uq_msg_conv_external: {
              conversationId,
              externalId: message.externalMessageId,
            },
          },
        })
      : null;

    if (existing && isUndecryptableMeta(existing.metadata) && !message.undecryptable) {
      // Chegou a cópia legível de uma mensagem que não tinha aberto:
      // substitui tipo/conteúdo mantendo id, horário e posição na conversa.
      const oldMeta = (existing.metadata ?? {}) as Record<string, any>;
      const replyTo = await this.resolveReplyContext(tx, conversationId, message);
      const updated = await tx.message.update({
        where: { id: existing.id },
        data: {
          type: message.type as unknown as PrismaContentType,
          content: message.content as any,
          metadata: {
            ...oldMeta,
            undecryptable: false,
            recoveredAt: new Date().toISOString(),
            rawPayload: safeJson(message.rawPayload),
            replyTo,
          },
        },
      });
      return { message: updated, isNew: false, recovered: true };
    }

    if (existing) {
      // Already persisted (either by outbound processor or a previous webhook).
      // Merge non-destructively: upgrade status, fill sentAt/deliveredAt.
      const patch: Record<string, any> = {};
      if (!existing.sentAt && isEcho) patch.sentAt = new Date();
      if (!existing.deliveredAt && !isEcho) patch.deliveredAt = new Date();
      if (isEcho && existing.status === MessageStatus.QUEUED) {
        patch.status = MessageStatus.SENT;
      }
      if (!isEcho && existing.status === MessageStatus.QUEUED) {
        patch.status = MessageStatus.DELIVERED;
      }
      if (Object.keys(patch).length === 0) {
        return { message: existing, isNew: false };
      }
      const updated = await tx.message.update({
        where: { id: existing.id },
        data: patch,
      });
      return { message: updated, isNew: false };
    }

    const replyTo = await this.resolveReplyContext(tx, conversationId, message);

    try {
      const created = await tx.message.create({
        data: {
          conversationId,
          direction,
          type: message.type as unknown as PrismaContentType,
          content: message.content as any,
          externalId: message.externalMessageId || null,
          status: isEcho ? MessageStatus.SENT : MessageStatus.DELIVERED,
          senderName: message.senderName || null,
          sentAt: isEcho ? new Date() : null,
          deliveredAt: isEcho ? null : new Date(),
          metadata: {
            rawPayload: safeJson(message.rawPayload),
            isEcho,
            replyTo,
            ...(message.undecryptable ? { undecryptable: true } : {}),
          },
        },
      });
      return { message: created, isNew: true };
    } catch (err: any) {
      if (err?.code === 'P2002') {
        // Lost a race — re-read and return as non-new (the racer wrote it).
        const racer = await tx.message.findUnique({
          where: {
            uq_msg_conv_external: {
              conversationId,
              externalId: message.externalMessageId,
            },
          },
        });
        if (racer) return { message: racer, isNew: false };
      }
      throw err;
    }
  }

  /**
   * Decide se a mensagem vai pro chatbot de regras (triagem).
   * - Sessão em andamento (status BOT): sempre continua.
   * - Conversa PENDING: só se ninguém já pegou (sem dono) — depois que a
   *   triagem transfere pra humano, a próxima mensagem NÃO pode cair no menu
   *   de novo (era o loop que prendia o cliente).
   * - `triggerConfig.onlyNewContacts` (padrão true): triagem só pra quem nunca
   *   falou com a gente. Cliente recorrente que reabre conversa vai direto
   *   pro vendedor.
   */
  private async shouldRouteToBot(
    channelId: string,
    conversationId: string,
    contactId: string,
    status: ConversationStatus,
    isNewContact: boolean,
  ): Promise<boolean> {
    const link = await this.prisma.chatbotFlowChannel.findFirst({
      where: {
        channelId,
        flow: { isActive: true, deletedAt: null },
      },
      select: { flow: { select: { triggerConfig: true } } },
    });
    if (!link) return false;
    if (status === ConversationStatus.BOT) return true;

    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { assignedToId: true, metadata: true },
    });
    if (!conv || conv.assignedToId) return false;
    const meta = (conv.metadata ?? {}) as Record<string, any>;
    if (meta.botDone) return false; // triagem já aconteceu nesta conversa

    const cfg = (link.flow.triggerConfig ?? {}) as Record<string, any>;
    const onlyNew = cfg.onlyNewContacts !== false;
    if (!onlyNew) return true;
    if (isNewContact) return true;
    // Contato antigo: só entra na triagem se nunca teve outra conversa.
    const others = await this.prisma.conversation.count({
      where: { contactId, id: { not: conversationId }, deletedAt: null },
    });
    return others === 0;
  }

  /**
   * Tira a conversa do arquivo quando o cliente escreve de novo. O status
   * (PENDING/OPEN/CLOSED) não é tocado — arquivo é ortogonal a status, então
   * ela reaparece exatamente onde estava na caixa. Fica registrado na auditoria
   * pra ninguém achar que a conversa "voltou sozinha" por mágica.
   */
  private async unarchiveOnInbound(conversationId: string): Promise<void> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { isArchived: true },
    });
    if (!conv?.isArchived) return;

    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { isArchived: false, archivedAt: null, archivedById: null },
    });
    await this.prisma.conversationAuditLog.create({
      data: {
        conversationId,
        action: 'UNARCHIVED',
        metadata: { trigger: 'inbound_message' },
      },
    });
    this.realtimeGateway.emitToConversation(conversationId, 'conversation:updated', {
      conversationId,
      isArchived: false,
    });
    this.logger.log(`Conversa desarquivada por mensagem do cliente: ${conversationId}`);
  }

  /**
   * Run the AI agent against this conversation if it should handle it.
   * Loaded conversation needs to be re-fetched here because the rule-based
   * chatbot above may have updated `status` / fields meanwhile.
   */
  private async tryAiAgent(
    conversationId: string,
    triggerMessageId: string,
  ): Promise<void> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
    });
    if (!conversation) return;

    const decision = await this.agentRouter.shouldHandle(conversation);
    if (!decision.handle) {
      this.logger.debug(
        `AI skipped for conv ${conversationId}: ${decision.reason}`,
      );
      return;
    }

    const triggerMessage = await this.prisma.message.findUnique({
      where: { id: triggerMessageId },
    });
    if (!triggerMessage) return;

    // REACTION/SYSTEM nunca dispara IA — não tem conteúdo pra responder.
    if (NON_TRIGGERING_MESSAGE_TYPES.includes(triggerMessage.type)) {
      this.logger.debug(
        `AI skipped: message type=${triggerMessage.type} not actionable`,
      );
      return;
    }

    this.scheduleAgentRun(conversationId, triggerMessageId);
  }

  /**
   * Debounced trigger: replaces any in-flight timer for this conversation
   * with a new one. The latest message always wins — older bursts get
   * dropped because by the time the timer fires, we re-fetch the latest
   * trigger anyway. Simple, no extra queue, no Redis state.
   *
   * If an agent run is already in flight for this conversation, we don't
   * stack another one — we just flag that a follow-up is needed. The
   * in-flight run sees the flag when it finishes and re-schedules.
   */
  private scheduleAgentRun(conversationId: string, triggerMessageId: string) {
    if (this.running.has(conversationId)) {
      this.followupNeeded.add(conversationId);
      this.logger.debug(
        `Agent already running for conv ${conversationId}; deferring trigger ${triggerMessageId}`,
      );
      return;
    }

    const existing = this.pendingRuns.get(conversationId);
    if (existing) {
      clearTimeout(existing);
      this.logger.debug(
        `Reset agent debounce for conv ${conversationId} (new trigger ${triggerMessageId})`,
      );
    }

    const timer = setTimeout(() => {
      this.pendingRuns.delete(conversationId);
      this.fireAgentRun(conversationId);
    }, AGENT_DEBOUNCE_MS);

    this.pendingRuns.set(conversationId, timer);
  }

  /**
   * Actually run the agent. Wrapped to:
   *  - mark the conversation as running so no parallel run starts
   *  - re-check after completion: if a new inbound landed during the run,
   *    schedule another debounced run on the latest message
   */
  private async fireAgentRun(conversationId: string): Promise<void> {
    if (this.running.has(conversationId)) return;
    this.running.add(conversationId);
    this.followupNeeded.delete(conversationId);

    try {
      // Re-fetch state — between scheduling and firing, the conversation
      // may have been claimed by a human, paused, or resolved.
      const conv = await this.prisma.conversation.findUnique({
        where: { id: conversationId },
      });
      if (!conv) return;

      const decision = await this.agentRouter.shouldHandle(conv);
      if (!decision.handle) {
        this.logger.debug(
          `AI skipped after debounce for conv ${conversationId}: ${decision.reason}`,
        );
        return;
      }

      // Always run against the LATEST actionable inbound — exclude
      // reactions/system events that arrived during the debounce window.
      // Otherwise the agent answers the 👍 instead of the real message.
      const latestInbound = await this.prisma.message.findFirst({
        where: {
          conversationId,
          direction: 'INBOUND',
          type: { notIn: NON_TRIGGERING_MESSAGE_TYPES },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (!latestInbound) {
        this.logger.debug(
          `AI skipped after debounce for conv ${conversationId}: no actionable inbound`,
        );
        return;
      }

      await this.agentRunner.run({
        conversation: conv,
        triggerMessage: latestInbound,
      });

      // IA respondeu (ou pelo menos o run terminou sem throw) — limpa o
      // timer reativo pra essa conversa e zera contador de tentativas.
      this.watchdog
        .cancelCheck(conversationId)
        .catch((err) =>
          this.logger.warn(
            `Watchdog cancelCheck failed for conv ${conversationId}: ${err?.message ?? err}`,
          ),
        );
    } catch (err: any) {
      this.logger.error(
        `Debounced agent run failed for conv ${conversationId}: ${err?.message ?? err}`,
      );
    } finally {
      this.running.delete(conversationId);
      // Customer kept typing during the run — re-arm the debounce so the
      // next reply addresses everything they sent, in one go.
      if (this.followupNeeded.delete(conversationId)) {
        this.logger.debug(
          `Re-arming debounce for conv ${conversationId} (followup needed)`,
        );
        this.scheduleAgentRun(conversationId, 'followup');
      }
    }
  }

  private async processStatus(data: StatusJobData): Promise<any> {
    const { status, channelId, webhookEventId } = data;
    if (!status?.externalMessageId) return;

    const statusMap: Record<string, MessageStatus> = {
      sent: MessageStatus.SENT,
      delivered: MessageStatus.DELIVERED,
      read: MessageStatus.READ,
      failed: MessageStatus.FAILED,
    };
    const dbStatus = statusMap[status.status];
    if (!dbStatus) return;

    // Special case: Instagram read events arrive with a watermark, not a mid.
    if (status.externalMessageId.startsWith('ig-read-watermark:')) {
      return this.processInstagramReadWatermark(channelId, status, webhookEventId);
    }

    const message = await this.prisma.message.findFirst({
      where: { externalId: status.externalMessageId },
    });
    if (!message) return;

    const updateData: Record<string, any> = {
      status: this.maxStatus(message.status, dbStatus),
    };
    if (dbStatus === MessageStatus.SENT && !message.sentAt) {
      updateData.sentAt = status.timestamp;
    }
    if (dbStatus === MessageStatus.DELIVERED && !message.deliveredAt) {
      updateData.deliveredAt = status.timestamp;
    }
    if (dbStatus === MessageStatus.READ && !message.readAt) {
      updateData.readAt = status.timestamp;
    }
    if (dbStatus === MessageStatus.FAILED) {
      updateData.failedReason = status.errorMessage;
    }

    const updated = await this.prisma.message.update({
      where: { id: message.id },
      data: updateData,
    });

    const payload = {
      messageId: message.id,
      status: updated.status,
      conversationId: message.conversationId,
    };
    this.realtimeGateway.emitToConversation(
      message.conversationId,
      'message:status',
      payload,
    );

    if (webhookEventId) await this.webhookEvents.markProcessed(webhookEventId);

    return { updated: message.id, status: updated.status };
  }

  /**
   * Mark every outbound message in channel's conversations as READ when their
   * `sentAt <= watermark`. Keeps the timeline consistent with what Meta shows.
   */
  private async processInstagramReadWatermark(
    channelId: string,
    status: StatusUpdate,
    webhookEventId?: string,
  ): Promise<any> {
    const watermark = status.timestamp;
    const candidates = await this.prisma.message.findMany({
      where: {
        direction: MessageDirection.OUTBOUND,
        status: { in: [MessageStatus.SENT, MessageStatus.DELIVERED] },
        sentAt: { lte: watermark },
        conversation: { channelId },
      },
      select: { id: true, conversationId: true },
      take: 500,
    });
    if (candidates.length === 0) return;

    await this.prisma.message.updateMany({
      where: { id: { in: candidates.map((c) => c.id) } },
      data: { status: MessageStatus.READ, readAt: watermark },
    });

    const byConv = new Map<string, string[]>();
    for (const c of candidates) {
      if (!byConv.has(c.conversationId)) byConv.set(c.conversationId, []);
      byConv.get(c.conversationId)!.push(c.id);
    }
    for (const [conversationId, messageIds] of byConv) {
      this.realtimeGateway.emitToConversation(conversationId, 'message:status', {
        messageIds,
        status: MessageStatus.READ,
        conversationId,
      });
    }

    if (webhookEventId) await this.webhookEvents.markProcessed(webhookEventId);
    return { updated: candidates.length, status: MessageStatus.READ };
  }

  private maxStatus(current: MessageStatus, next: MessageStatus): MessageStatus {
    // Never regress status: QUEUED → SENT → DELIVERED → READ. FAILED wins unless already READ.
    const order: Record<MessageStatus, number> = {
      [MessageStatus.QUEUED]: 0,
      [MessageStatus.SENT]: 1,
      [MessageStatus.DELIVERED]: 2,
      [MessageStatus.READ]: 3,
      [MessageStatus.FAILED]: 4,
    };
    if (current === MessageStatus.READ && next !== MessageStatus.READ) return current;
    return order[next] >= order[current] ? next : current;
  }
}

function safeJson(value: unknown): any {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return null;
  }
}
