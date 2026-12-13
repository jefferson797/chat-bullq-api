-- CreateTable
CREATE TABLE "status_posts" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "created_by_user_id" TEXT,
    "created_by_name" TEXT,
    "type" TEXT NOT NULL,
    "text" TEXT,
    "media_url" TEXT,
    "background_color" INTEGER,
    "font" INTEGER,
    "max_recipients" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'SENT',
    "external_id" TEXT,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "status_posts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "status_posts_organization_id_created_at_idx" ON "status_posts"("organization_id", "created_at");

-- AddForeignKey
ALTER TABLE "status_posts" ADD CONSTRAINT "status_posts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "status_posts" ADD CONSTRAINT "status_posts_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

