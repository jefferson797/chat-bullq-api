// Recupera a "resposta citada" das mensagens antigas do WhatsApp (Zappfy).
//
// Por que existe: até 13/12/2026 o leitor do webhook da Zappfy procurava o ID
// da mensagem citada em `content.contextInfo.stanzaId`, mas a Uazapi manda em
// `message.quoted`. Resultado: quando o cliente segurava uma foto e respondia
// "imprime essa", o operador via só o texto, sem saber qual foto era. O ID
// sempre esteve guardado no `metadata.rawPayload` — este script lê de lá e
// preenche `metadata.replyTo` (ID interno, preview, autor e tipo da citada).
//
// Só mexe em mensagens com replyTo vazio. Idempotente: rodar 2x não duplica.
//
// Uso em PRODUÇÃO (Terminal do Mac, com o cofre carregado):
//   set -a; . ~/.config/tuner/secrets.env; set +a
//   node scripts/backfill-reply-quotes.js            # dry-run: só conta
//   APPLY=1 node scripts/backfill-reply-quotes.js    # aplica
// Uso LOCAL (banco de dev):
//   DATABASE_URL=postgresql://... node scripts/backfill-reply-quotes.js
const { Client } = require('pg');

// Só https: o token não viaja sem cadeado (mesma regra do tuner-deploy).
const C = (process.env.COOLIFY_URL || 'https://painel.tunergroup.com.br/api/v1').replace(/\/+$/, '');
const DB = 'kka8xutfwwehe22em8cac1cf'; // chat-bullq-postgres no Coolify
const TOKEN = process.env.COOLIFY_TOKEN;
const LOCAL_URL = process.env.DATABASE_URL_LOCAL || (process.env.LOCAL === '1' ? process.env.DATABASE_URL : '');
const APPLY = process.env.APPLY === '1';
const PUBLIC_PORT = 5434;

const h = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPE_LABELS = {
  IMAGE: '📷 Foto',
  VIDEO: '🎥 Vídeo',
  AUDIO: '🎤 Áudio',
  DOCUMENT: '📄 Documento',
  STICKER: 'Figurinha',
  LOCATION: '📍 Localização',
  CONTACT: '👤 Contato',
};
// Mesma regra de src/common/utils/reply-preview.util.ts
// Corta por caractere inteiro: .slice() pode partir um emoji ao meio e o
// Postgres recusa o JSON ("invalid input syntax for type json").
const cut = (s, max = 160) => { const a = Array.from(s); return a.length > max ? a.slice(0, max).join('') : s; };
function previewText(type, content) {
  const c = content || {};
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

async function setPublic(isPublic) {
  const body = isPublic ? { is_public: true, public_port: PUBLIC_PORT } : { is_public: false };
  const r = await fetch(`${C}/databases/${DB}`, { method: 'PATCH', headers: h, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`PATCH is_public=${isPublic}: ${r.status} ${await r.text()}`);
}

async function connectProd(info) {
  for (let i = 0; i < 20; i++) {
    const client = new Client({
      host: '76.13.175.154', port: PUBLIC_PORT,
      user: info.postgres_user, password: info.postgres_password, database: info.postgres_db,
      connectionTimeoutMillis: 5000,
    });
    try { await client.connect(); return client; } catch { await sleep(3000); }
  }
  throw new Error('não conectou no banco (porta pública não abriu?)');
}

const QUOTED = `coalesce(
  nullif(m.metadata#>>'{rawPayload,message,quoted}', ''),
  nullif(m.metadata#>>'{rawPayload,quoted}', ''))`;

async function run(client) {
  const { rows } = await client.query(`
    SELECT m.id, ${QUOTED} AS quoted,
           o.id AS o_id, o.type AS o_type, o.content AS o_content, o.direction AS o_dir,
           o.sender_name AS o_sender_name, u.name AS o_user_name, ct.name AS contact_name
    FROM messages m
    JOIN conversations cv ON cv.id = m.conversation_id
    LEFT JOIN contacts ct ON ct.id = cv.contact_id
    LEFT JOIN messages o ON o.conversation_id = m.conversation_id AND o.external_id = ${QUOTED}
    LEFT JOIN users u ON u.id = o.sender_id
    WHERE ${QUOTED} IS NOT NULL
      AND (m.metadata->'replyTo' IS NULL OR m.metadata->'replyTo' = 'null'::jsonb)`);

  const found = rows.filter((r) => r.o_id).length;
  console.log(`respostas sem citação: ${rows.length} | citada encontrada no histórico: ${found} | fora do histórico: ${rows.length - found}`);
  if (!APPLY) {
    console.log('dry-run — nada alterado. Rode com APPLY=1 para aplicar.');
    return;
  }

  let n = 0;
  let falhas = 0;
  for (const r of rows) {
    const replyTo = r.o_id
      ? {
          externalMessageId: r.quoted,
          messageId: r.o_id,
          type: r.o_type,
          previewText: previewText(r.o_type, r.o_content),
          senderName:
            r.o_dir === 'INBOUND'
              ? r.o_sender_name || r.contact_name || 'Cliente'
              : r.o_user_name || r.o_sender_name || 'Você',
        }
      : { externalMessageId: r.quoted, missing: true };
    try {
      await client.query(
        `UPDATE messages SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{replyTo}', $2::jsonb) WHERE id = $1`,
        [r.id, JSON.stringify(replyTo)],
      );
      n++;
    } catch (e) {
      falhas++;
      console.warn(`  pulei ${r.id}: ${e.message}`);
    }
  }
  console.log(`atualizadas: ${n}${falhas ? ` | puladas: ${falhas}` : ''}`);
}

(async () => {
  if (LOCAL_URL) {
    const client = new Client({ connectionString: LOCAL_URL });
    await client.connect();
    try { await run(client); } finally { await client.end(); }
    return;
  }
  if (!TOKEN) {
    console.error('COOLIFY_TOKEN ausente. Rode: set -a; . ~/.config/tuner/secrets.env; set +a');
    process.exit(1);
  }
  const info = await (await fetch(`${C}/databases/${DB}`, { headers: h })).json();
  await setPublic(true);
  let client;
  try {
    client = await connectProd(info);
    await run(client);
  } finally {
    if (client) await client.end().catch(() => {});
    await setPublic(false);
    console.log('porta pública do banco fechada');
  }
})().catch((e) => {
  console.error('ERRO:', e.message);
  process.exit(1);
});
