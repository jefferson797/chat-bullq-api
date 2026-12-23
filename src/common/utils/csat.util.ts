/**
 * Pesquisa de satisfação (CSAT): configuração por empresa e regras puras.
 *
 * A configuração mora em `Organization.settings.csat` (JSON), para cada empresa
 * ter as próprias perguntas sem mexer no código:
 *
 *   {
 *     "cooldownDays": 60,
 *     "questions": [
 *       { "id": "uso", "label": "Para que você usa o DTF?", "type": "choice",
 *         "options": ["Revenda", "Marca própria", "Uniformes", "Personalizados", "Outro"] },
 *       { "id": "sugestao", "label": "O que podemos melhorar?", "type": "text" }
 *     ]
 *   }
 */

export type CsatQuestionType = 'choice' | 'multi' | 'text';

export interface CsatQuestion {
  id: string;
  label: string;
  type: CsatQuestionType;
  options?: string[];
  required?: boolean;
}

export interface CsatConfig {
  /** Dias mínimos entre duas pesquisas para o MESMO cliente. */
  cooldownDays: number;
  questions: CsatQuestion[];
  /**
   * Página própria da empresa para a pesquisa (ex.: "https://exatek.com.br/pesquisa/{token}").
   * Sem ela, o convite aponta para a página padrão do Conversas (/avaliar/:token).
   */
  pageUrl: string | null;
}

export const CSAT_DEFAULT_COOLDOWN_DAYS = 60;
export const CSAT_TEXT_MAX = 500;

/** Lê e saneia `settings.csat`. Qualquer coisa malformada é ignorada (nunca quebra o envio). */
export function readCsatConfig(settings: unknown): CsatConfig {
  const raw = (settings && typeof settings === 'object' ? (settings as any).csat : null) ?? {};
  const cooldown = Number(raw.cooldownDays);
  const questions: CsatQuestion[] = [];
  const ids = new Set<string>();
  for (const q of Array.isArray(raw.questions) ? raw.questions : []) {
    if (!q || typeof q.id !== 'string' || typeof q.label !== 'string') continue;
    const id = q.id.trim();
    if (!id || ids.has(id)) continue;
    const type: CsatQuestionType = q.type === 'multi' || q.type === 'text' ? q.type : 'choice';
    const options = Array.isArray(q.options)
      ? q.options.filter((o: unknown) => typeof o === 'string' && o.trim()).map((o: string) => o.trim())
      : [];
    if (type !== 'text' && options.length < 2) continue; // escolha sem opções não faz sentido
    ids.add(id);
    questions.push({ id, label: q.label.trim(), type, ...(type !== 'text' ? { options } : {}), required: q.required === true });
  }
  const page = typeof raw.pageUrl === 'string' ? raw.pageUrl.trim() : '';
  return {
    cooldownDays: Number.isFinite(cooldown) && cooldown >= 0 ? cooldown : CSAT_DEFAULT_COOLDOWN_DAYS,
    questions,
    pageUrl: /^https:\/\/[^\s]+$/.test(page) && page.includes('{token}') ? page : null,
  };
}

/**
 * Valida as respostas contra as perguntas configuradas. Ignora chaves que não são
 * perguntas; recusa opção que não existe; corta texto longo. Devolve o objeto limpo
 * ou o erro (mensagem para o cliente).
 */
export function cleanCsatAnswers(
  questions: CsatQuestion[],
  answers: unknown,
): { ok: true; value: Record<string, string | string[]> } | { ok: false; error: string } {
  const input = answers && typeof answers === 'object' ? (answers as Record<string, unknown>) : {};
  const out: Record<string, string | string[]> = {};
  for (const q of questions) {
    const v = input[q.id];
    const vazio = v == null || v === '' || (Array.isArray(v) && v.length === 0);
    if (vazio) {
      if (q.required) return { ok: false, error: `Responda: ${q.label}` };
      continue;
    }
    if (q.type === 'text') {
      if (typeof v !== 'string') return { ok: false, error: `Resposta inválida: ${q.label}` };
      const t = v.trim().slice(0, CSAT_TEXT_MAX);
      if (t) out[q.id] = t;
    } else if (q.type === 'choice') {
      if (typeof v !== 'string' || !q.options!.includes(v)) return { ok: false, error: `Opção inválida: ${q.label}` };
      out[q.id] = v;
    } else {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !q.options!.includes(x))) {
        return { ok: false, error: `Opção inválida: ${q.label}` };
      }
      out[q.id] = [...new Set(v as string[])];
    }
  }
  return { ok: true, value: out };
}

/**
 * A mensagem do cliente é só um "obrigado"/"ok"/nota/emoji, típico de quem responde
 * ao convite da pesquisa? Lista FECHADA de propósito: qualquer coisa além disso
 * ("preciso de mais 2 metros") reabre a conversa normalmente.
 */
export function isCsatAck(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[!.,;:?~*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return false;
  // Só emoji / símbolos (👍, 🙏, ❤️, 😊…)
  if (!/[a-z0-9]/.test(t) && t.length <= 12) return true;
  const palavras =
    /^(?:(?:muito|mto|mt)\s+)?(?:obrigad[oa]s?|obg|obgd[oa]?|brigad[oa]|vlw|valeu+|ok+|okay|blz|beleza|top|show|perfeito|otimo|massa|de nada|tmj|amem|[1-5]|nota [1-5]|[1-5] estrelas?)(?:\s+(?:[^a-z0-9\s]+|pela atencao|por tudo|demais))*(?:\s+[^a-z0-9\s]+)*$/;
  return palavras.test(t);
}

/** Nota 1–5 mandada como resposta solta no WhatsApp ("5", "nota 5", "5 estrelas"). */
export function csatScoreFromText(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = text.trim().toLowerCase().match(/^(?:nota\s*)?([1-5])(?:\s*estrelas?)?[!. ]*$/);
  return m ? Number(m[1]) : null;
}

/**
 * Horário de envio "educado" em São Paulo: se cair fora de seg–sex 9h–19h ou
 * sábado 9h–13h, empurra para o próximo dia útil às 10h. Domingo nunca.
 */
export function nextPoliteSendAt(target: Date): Date {
  const SP_OFFSET_H = -3; // Brasil sem horário de verão desde 2019
  const sp = new Date(target.getTime() + SP_OFFSET_H * 3_600_000); // "relógio" de SP em UTC
  const dow = sp.getUTCDay();
  const h = sp.getUTCHours() + sp.getUTCMinutes() / 60;
  const ok = (dow >= 1 && dow <= 5 && h >= 9 && h < 19) || (dow === 6 && h >= 9 && h < 13);
  if (ok) return target;
  const d = new Date(Date.UTC(sp.getUTCFullYear(), sp.getUTCMonth(), sp.getUTCDate(), 10, 0));
  // antes das 9h num dia útil: mesmo dia às 10h; senão, avança até o próximo dia útil
  if (!(dow >= 1 && dow <= 5 && h < 9)) {
    do d.setUTCDate(d.getUTCDate() + 1);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  }
  return new Date(d.getTime() - SP_OFFSET_H * 3_600_000);
}
