import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AutoReplyConfig, Weekday, mergeAutoReplyConfig } from '../auto-replies/auto-reply.types';

/**
 * RADAR DO ATENDIMENTO — o que o dono precisa ver AGORA para dar um toque na
 * vendedora: quem está esperando resposta, lead novo sem resposta, conversa sem
 * dono e cliente que esfriou. Só regras objetivas (sem IA): cada alerta diz o
 * que aconteceu, há quanto tempo e traz o recado pronto para mandar à vendedora.
 *
 * Tempo de espera conta só o HORÁRIO DE ATENDIMENTO da empresa (Respostas
 * automáticas › horário, sem o almoço): cliente que escreveu às 23h não vira
 * "esperando 9 horas" às 8h da manhã.
 */

export type TipoAlerta = 'LEAD_SEM_RESPOSTA' | 'ESPERANDO' | 'SEM_DONO' | 'ESFRIOU';
export type Gravidade = 'critico' | 'atencao' | 'info';

export interface AlertaAtendimento {
  tipo: TipoAlerta;
  gravidade: Gravidade;
  conversationId: string;
  contato: { id: string; nome: string };
  vendedor: { id: string; nome: string } | null;
  /** Minutos úteis esperando (ou parados, no ESFRIOU: dias corridos × 1440). */
  minutos: number;
  desde: string;
  /** Prévia da última mensagem (do cliente, ou nossa no ESFRIOU). */
  ultimaMensagem: string;
  titulo: string;
  /** Recado pronto para mandar à vendedora. */
  recado: string;
}

export interface VendedorRadar {
  id: string;
  nome: string;
  avatarUrl: string | null;
  esperando: number;
  leadsSemResposta: number;
  maiorEsperaMin: number | null;
  conversasHoje: number;
  /** Mediana do tempo até a 1ª resposta das conversas de hoje (minutos corridos). */
  primeiraRespostaHojeMin: number | null;
  situacao: 'ok' | 'atencao' | 'critico';
}

/** Réguas (minutos ÚTEIS). */
const LIMITE = {
  lead: { atencao: 5, critico: 15 },
  esperando: { atencao: 15, critico: 60 },
  semDono: 5,
  esfriouDias: { de: 2, ate: 10 },
};

const DIAS: Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const hm = (s: string) => {
  const [h, m] = s.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/** Partes da data no fuso da empresa. */
function local(d: Date, tz: string) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
    .formatToParts(d)
    .reduce<Record<string, string>>((a, x) => ((a[x.type] = x.value), a), {});
  const dow = (({ Sun: 'sun', Mon: 'mon', Tue: 'tue', Wed: 'wed', Thu: 'thu', Fri: 'fri', Sat: 'sat' }) as Record<string, Weekday>)[p.weekday] ?? 'mon';
  return { dow, minutos: (p.hour === '24' ? 0 : Number(p.hour)) * 60 + Number(p.minute), dia: `${p.year}-${p.month}-${p.day}` };
}

/** Janelas de atendimento de um dia, sem o almoço. */
function janelasDoDia(cfg: AutoReplyConfig, dow: Weekday): [number, number][] {
  const base = (cfg.businessHours?.[dow] ?? []).map(([a, b]) => [hm(a), hm(b)] as [number, number]);
  if (!cfg.lunch?.enabled || !base.length) return base;
  const [la, lb] = [hm(cfg.lunch.start), hm(cfg.lunch.end)];
  const out: [number, number][] = [];
  for (const [a, b] of base) {
    if (lb <= a || la >= b) out.push([a, b]);
    else {
      if (la > a) out.push([a, la]);
      if (lb < b) out.push([lb, b]);
    }
  }
  return out;
}

/**
 * Minutos de atendimento entre `de` e `ate`. Sem nenhum horário configurado,
 * conta o tempo corrido. Anda de minuto em minuto do dia local por janela — até
 * 14 dias para trás (espera maior que isso já é crítica de qualquer jeito).
 */
export function minutosUteis(cfg: AutoReplyConfig, de: Date, ate: Date): number {
  if (ate <= de) return 0;
  const temHorario = DIAS.some((d) => (cfg.businessHours?.[d] ?? []).length > 0);
  if (!temHorario) return Math.round((ate.getTime() - de.getTime()) / 60000);
  const tz = cfg.timezone || 'America/Sao_Paulo';
  const inicio = Math.max(de.getTime(), ate.getTime() - 14 * 86_400_000);
  let total = 0;
  // Percorre dia local a dia local, a partir do dia de `inicio`.
  let cursor = inicio;
  for (let i = 0; i < 16 && cursor < ate.getTime(); i++) {
    const L = local(new Date(cursor), tz);
    // Instante da meia-noite local deste dia ≈ cursor − minutos locais.
    const meiaNoite = cursor - L.minutos * 60000 - (new Date(cursor).getSeconds() * 1000 + new Date(cursor).getMilliseconds());
    for (const [a, b] of janelasDoDia(cfg, L.dow)) {
      const ini = Math.max(meiaNoite + a * 60000, cursor);
      const fim = Math.min(meiaNoite + b * 60000, ate.getTime());
      if (fim > ini) total += (fim - ini) / 60000;
    }
    cursor = meiaNoite + 86_400_000;
  }
  return Math.round(total);
}

function previa(tipo: string, content: unknown): string {
  const c = (content ?? {}) as Record<string, unknown>;
  const t = typeof c.text === 'string' ? c.text : typeof c.caption === 'string' ? c.caption : '';
  if (t.trim()) return t.trim().replace(/\s+/g, ' ').slice(0, 160);
  const rot: Record<string, string> = { IMAGE: '📷 foto', AUDIO: '🎤 áudio', VIDEO: '🎬 vídeo', DOCUMENT: '📄 documento', STICKER: 'figurinha', LOCATION: '📍 localização' };
  return rot[tipo] ?? 'mensagem';
}

export function duracao(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
  const d = Math.floor(h / 24);
  return `${d} ${d === 1 ? 'dia' : 'dias'}`;
}

const primeiro = (n?: string | null) => (n ?? '').trim().split(/\s+/)[0] || 'cliente';

@Injectable()
export class RadarAtendimentoService {
  constructor(private readonly prisma: PrismaService) {}

  async radar(organizationId: string) {
    const agora = new Date();
    const org = await this.prisma.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
    const cfg = mergeAutoReplyConfig(((org?.settings as Record<string, unknown>) ?? {}).autoReply);
    const tz = cfg.timezone || 'America/Sao_Paulo';

    // Conversas vivas (sem grupo, sem arquivada, sem bot) e a ÚLTIMA mensagem de cada uma.
    const convs = await this.prisma.conversation.findMany({
      where: {
        organizationId,
        isGroup: false,
        deletedAt: null,
        isArchived: false,
        status: { in: ['OPEN', 'PENDING', 'WAITING'] },
        lastMessageAt: { gte: new Date(agora.getTime() - (LIMITE.esfriouDias.ate + 1) * 86_400_000) },
      },
      select: {
        id: true,
        createdAt: true,
        firstResponseAt: true,
        assignedToId: true,
        assignedTo: { select: { id: true, name: true } },
        contact: { select: { id: true, name: true, firstName: true, phone: true, createdAt: true } },
      },
      take: 2000,
    });
    const ids = convs.map((c) => c.id);
    const ultimas = ids.length
      ? await this.prisma.$queryRaw<{ conversation_id: string; direction: string; type: string; content: unknown; created_at: Date }[]>`
          SELECT DISTINCT ON (conversation_id) conversation_id, direction::text AS direction, type::text AS type, content, created_at
          FROM messages
          WHERE conversation_id IN (${Prisma.join(ids)}) AND type <> 'SYSTEM' AND type <> 'REACTION' AND revoked_at IS NULL
          ORDER BY conversation_id, created_at DESC`
      : [];
    // A primeira mensagem do cliente que ficou sem resposta (para medir a espera inteira).
    const esperaDesde = ids.length
      ? await this.prisma.$queryRaw<{ conversation_id: string; desde: Date }[]>`
          SELECT m.conversation_id, MIN(m.created_at) AS desde
          FROM messages m
          WHERE m.conversation_id IN (${Prisma.join(ids)}) AND m.direction = 'INBOUND' AND m.type <> 'SYSTEM' AND m.type <> 'REACTION'
            AND m.created_at > COALESCE((SELECT MAX(o.created_at) FROM messages o
                                         WHERE o.conversation_id = m.conversation_id AND o.direction = 'OUTBOUND' AND o.type <> 'SYSTEM'), 'epoch')
          GROUP BY m.conversation_id`
      : [];
    const ultima = new Map(ultimas.map((u) => [u.conversation_id, u]));
    const desdeMap = new Map(esperaDesde.map((e) => [e.conversation_id, e.desde]));

    const alertas: AlertaAtendimento[] = [];
    for (const c of convs) {
      const u = ultima.get(c.id);
      if (!u) continue;
      const nomeContato = c.contact.name || [c.contact.firstName].filter(Boolean).join(' ') || c.contact.phone || 'Cliente';
      const vend = c.assignedTo ? { id: c.assignedTo.id, nome: c.assignedTo.name } : null;
      const pv = primeiro(vend?.nome);
      const pc = primeiro(nomeContato);

      if (u.direction === 'INBOUND') {
        const desde = desdeMap.get(c.id) ?? u.created_at;
        const min = minutosUteis(cfg, desde, agora);
        const leadNovo = !c.firstResponseAt && c.contact.createdAt.getTime() >= c.createdAt.getTime() - 3_600_000;
        let tipo: TipoAlerta | null = null;
        let grav: Gravidade = 'atencao';
        if (leadNovo && min >= LIMITE.lead.atencao) {
          tipo = 'LEAD_SEM_RESPOSTA';
          grav = min >= LIMITE.lead.critico ? 'critico' : 'atencao';
        } else if (!vend && min >= LIMITE.semDono) {
          tipo = 'SEM_DONO';
          grav = min >= LIMITE.esperando.critico ? 'critico' : 'atencao';
        } else if (min >= LIMITE.esperando.atencao) {
          tipo = 'ESPERANDO';
          grav = min >= LIMITE.esperando.critico ? 'critico' : 'atencao';
        }
        if (!tipo) continue;
        const tempo = duracao(min);
        const titulo =
          tipo === 'LEAD_SEM_RESPOSTA'
            ? `Lead novo sem resposta há ${tempo}`
            : tipo === 'SEM_DONO'
              ? `Sem vendedor e esperando há ${tempo}`
              : `Cliente esperando resposta há ${tempo}`;
        const recado =
          tipo === 'SEM_DONO'
            ? `Pessoal, ${nomeContato} está esperando há ${tempo} e a conversa está sem dono. Alguém assume agora?`
            : tipo === 'LEAD_SEM_RESPOSTA'
              ? `${pv}, ${pc} é lead novo e ainda não recebeu nenhuma resposta (${tempo}). Responde agora? Lead esfria rápido.`
              : `${pv}, ${pc} está esperando sua resposta há ${tempo}. Consegue responder agora?`;
        alertas.push({
          tipo, gravidade: grav, conversationId: c.id, contato: { id: c.contact.id, nome: nomeContato }, vendedor: vend,
          minutos: min, desde: desde.toISOString(), ultimaMensagem: previa(u.type, u.content), titulo, recado,
        });
      } else {
        // Nossa última mensagem e o cliente sumiu: follow-up (informativo).
        const dias = Math.floor((agora.getTime() - u.created_at.getTime()) / 86_400_000);
        if (dias < LIMITE.esfriouDias.de || dias > LIMITE.esfriouDias.ate) continue;
        alertas.push({
          tipo: 'ESFRIOU', gravidade: 'info', conversationId: c.id, contato: { id: c.contact.id, nome: nomeContato }, vendedor: vend,
          minutos: dias * 1440, desde: u.created_at.toISOString(), ultimaMensagem: previa(u.type, u.content),
          titulo: `Cliente parou de responder há ${dias} dias`,
          recado: `${pv}, ${pc} parou de responder há ${dias} dias depois da nossa última mensagem. Vale um follow-up hoje?`,
        });
      }
    }
    const peso: Record<Gravidade, number> = { critico: 0, atencao: 1, info: 2 };
    alertas.sort((a, b) => peso[a.gravidade] - peso[b.gravidade] || b.minutos - a.minutos);

    // Por vendedor: o que está com ele agora + como foi hoje.
    const hoje = local(agora, tz).dia;
    const inicioHoje = new Date(agora.getTime() - local(agora, tz).minutos * 60000 - agora.getSeconds() * 1000);
    const [membros, deHoje] = await Promise.all([
      this.prisma.userOrganization.findMany({
        where: { organizationId },
        select: { user: { select: { id: true, name: true, avatarUrl: true } } },
      }),
      this.prisma.conversation.findMany({
        where: { organizationId, isGroup: false, deletedAt: null, createdAt: { gte: inicioHoje }, assignedToId: { not: null } },
        select: { assignedToId: true, createdAt: true, firstResponseAt: true },
      }),
    ]);
    const vendedores = new Map<string, VendedorRadar>();
    const garantir = (id: string, nome: string, avatarUrl: string | null = null) => {
      if (!vendedores.has(id)) {
        vendedores.set(id, { id, nome, avatarUrl, esperando: 0, leadsSemResposta: 0, maiorEsperaMin: null, conversasHoje: 0, primeiraRespostaHojeMin: null, situacao: 'ok' });
      }
      return vendedores.get(id)!;
    };
    for (const m of membros) garantir(m.user.id, m.user.name, m.user.avatarUrl);
    for (const a of alertas) {
      if (!a.vendedor || a.tipo === 'ESFRIOU') continue;
      const v = garantir(a.vendedor.id, a.vendedor.nome);
      v.esperando++;
      if (a.tipo === 'LEAD_SEM_RESPOSTA') v.leadsSemResposta++;
      v.maiorEsperaMin = Math.max(v.maiorEsperaMin ?? 0, a.minutos);
      if (a.gravidade === 'critico') v.situacao = 'critico';
      else if (v.situacao === 'ok') v.situacao = 'atencao';
    }
    const tempos = new Map<string, number[]>();
    for (const c of deHoje) {
      const v = vendedores.get(c.assignedToId!);
      if (!v) continue;
      v.conversasHoje++;
      if (c.firstResponseAt) {
        const l = tempos.get(v.id) ?? [];
        l.push(Math.max(0, Math.round((c.firstResponseAt.getTime() - c.createdAt.getTime()) / 60000)));
        tempos.set(v.id, l);
      }
    }
    for (const [id, l] of tempos) {
      l.sort((a, b) => a - b);
      const meio = Math.floor(l.length / 2);
      vendedores.get(id)!.primeiraRespostaHojeMin = l.length % 2 ? l[meio] : Math.round((l[meio - 1] + l[meio]) / 2);
    }
    // Quem não atende hoje e não tem nada parado não precisa de card.
    const listaVend = [...vendedores.values()]
      .filter((v) => v.conversasHoje > 0 || v.esperando > 0)
      .sort((a, b) => ({ critico: 0, atencao: 1, ok: 2 })[a.situacao] - ({ critico: 0, atencao: 1, ok: 2 })[b.situacao] || b.esperando - a.esperando || a.nome.localeCompare(b.nome, 'pt-BR'));

    const esperando = alertas.filter((a) => a.tipo !== 'ESFRIOU');
    const tempos1a = deHoje.filter((c) => c.firstResponseAt).map((c) => Math.max(0, (c.firstResponseAt!.getTime() - c.createdAt.getTime()) / 60000)).sort((a, b) => a - b);
    const meio = Math.floor(tempos1a.length / 2);
    return {
      geradoEm: agora.toISOString(),
      dia: hoje,
      expedienteAberto: minutosUteis(cfg, new Date(agora.getTime() - 60000), agora) > 0,
      resumo: {
        esperandoAgora: esperando.length,
        criticos: esperando.filter((a) => a.gravidade === 'critico').length,
        leadsSemResposta: esperando.filter((a) => a.tipo === 'LEAD_SEM_RESPOSTA').length,
        semDono: esperando.filter((a) => a.tipo === 'SEM_DONO').length,
        maiorEsperaMin: esperando.length ? Math.max(...esperando.map((a) => a.minutos)) : null,
        conversasHoje: deHoje.length,
        primeiraRespostaHojeMin: tempos1a.length ? Math.round(tempos1a.length % 2 ? tempos1a[meio] : (tempos1a[meio - 1] + tempos1a[meio]) / 2) : null,
        esfriaram: alertas.filter((a) => a.tipo === 'ESFRIOU').length,
      },
      vendedores: listaVend,
      alertas,
      regras: LIMITE,
    };
  }
}
