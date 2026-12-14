import { Injectable } from '@nestjs/common';
import { MessageContentType, Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';

@Injectable()
export class MessagesRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: Prisma.MessageUncheckedCreateInput) {
    return this.prisma.message.create({ data });
  }

  async findByConversation(
    conversationId: string,
    skip: number,
    take: number,
    filters: { types?: string[]; q?: string } = {},
  ) {
    const VALID = new Set(Object.values(MessageContentType) as string[]);
    const types = (filters.types ?? []).filter((t) => VALID.has(t)) as MessageContentType[];
    const where: Prisma.MessageWhereInput = { conversationId };
    if (types.length) where.type = { in: types };
    if (filters.q) {
      // Busca sem diferenciar maiúscula/minúscula em texto, legenda e nome do
      // arquivo (campos do JSON `content`). Escapa % e _ do termo.
      const like = `%${filters.q.slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const hits = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM messages
        WHERE conversation_id = ${conversationId}
          AND revoked_at IS NULL
          AND (content->>'text' ILIKE ${like}
            OR content->>'caption' ILIKE ${like}
            OR content->>'fileName' ILIKE ${like})`;
      where.id = { in: hits.map((h) => h.id) };
    }
    const [messages, total] = await this.prisma.$transaction([
      this.prisma.message.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          sender: { select: { id: true, name: true, avatarUrl: true } },
        },
      }),
      this.prisma.message.count({ where }),
    ]);
    return { messages: messages.reverse(), total };
  }

  async findById(id: string) {
    return this.prisma.message.findUnique({ where: { id } });
  }

  async updateStatus(id: string, data: Prisma.MessageUpdateInput) {
    return this.prisma.message.update({ where: { id }, data });
  }
}
