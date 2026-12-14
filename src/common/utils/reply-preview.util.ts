/**
 * Texto curto que representa uma mensagem citada ("respondeu a ...").
 * Usado tanto quando o operador responde pela nossa UI quanto quando o
 * cliente responde uma mensagem pelo WhatsApp — a UI mostra isso na
 * caixinha de citação em cima da bolha.
 */
const TYPE_LABELS: Record<string, string> = {
  IMAGE: '📷 Foto',
  VIDEO: '🎥 Vídeo',
  AUDIO: '🎤 Áudio',
  DOCUMENT: '📄 Documento',
  STICKER: 'Figurinha',
  LOCATION: '📍 Localização',
  CONTACT: '👤 Contato',
};

/** Corta por caractere inteiro (não parte emoji ao meio — o Postgres recusa
 *  JSON com metade de um emoji, "invalid input syntax for type json"). */
function cut(s: string, max = 160): string {
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join('') : s;
}

export function buildReplyPreviewText(type: string, content: unknown): string {
  const c = (content ?? {}) as Record<string, any>;
  const text =
    (typeof c.text === 'string' && c.text.trim()) ||
    (typeof c.caption === 'string' && c.caption.trim()) ||
    '';
  const label = TYPE_LABELS[String(type).toUpperCase()];
  if (label && text) return cut(`${label} · ${text}`);
  if (label) return label;
  if (text) return cut(text);
  if (typeof c.fileName === 'string' && c.fileName) return `📄 ${c.fileName}`;
  return `[${String(type).toLowerCase()}]`;
}
