-- AlterTable
ALTER TABLE "status_posts" ADD COLUMN "send_info" JSONB;

-- CreateIndex
CREATE INDEX "status_posts_external_id_idx" ON "status_posts"("external_id");
