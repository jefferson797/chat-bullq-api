/**
 * Mensagem que chegou do WhatsApp sem abrir ("Undecryptable"). Acontece no
 * WhatsApp Web/aparelho conectado — quase sempre na 1ª mensagem de um contato
 * novo, antes das chaves de criptografia sincronizarem. O celular tem o
 * conteúdo; a Uazapi deixa pedir uma cópia via `POST /message/reload`.
 */
export const UNDECRYPTABLE_TEXT =
  '⏳ Esta mensagem não abriu no WhatsApp. Já pedimos uma cópia ao celular — o conteúdo aparece aqui sozinho quando chegar.';

/** Tentativas automáticas de recuperação (atraso após a chegada). A Uazapi já
 *  tenta uma vez sozinha na hora; o celular às vezes só responde depois de
 *  abrir o app, por isso as tentativas vão espaçando. */
export const UNDECRYPTABLE_RETRY_DELAYS_MS = [
  30_000,
  3 * 60_000,
  15 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
];

export function isUndecryptableMeta(metadata: unknown): boolean {
  return !!(metadata && typeof metadata === 'object' && (metadata as any).undecryptable === true);
}
