-- Pesquisa de satisfação: quando o convite saiu (limite por cliente) e respostas às perguntas extras.
ALTER TABLE "conversation_ratings" ADD COLUMN "invite_sent_at" TIMESTAMP(3);
ALTER TABLE "conversation_ratings" ADD COLUMN "answers" JSONB;
-- Convites antigos já tinham saído no momento do pedido.
UPDATE "conversation_ratings" r SET "invite_sent_at" = r."requested_at"
  WHERE EXISTS (SELECT 1 FROM "messages" m WHERE m."conversation_id" = r."conversation_id" AND m."metadata"->>'source' = 'csat');
