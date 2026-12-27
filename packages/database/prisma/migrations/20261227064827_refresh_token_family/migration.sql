-- Groups refresh tokens by login ("family") for reuse detection.

-- Added in three steps so the migration also works on a table with rows:
-- each existing token becomes its own family (its own id is a unique UUID).
ALTER TABLE "refresh_tokens" ADD COLUMN "family_id" UUID;
UPDATE "refresh_tokens" SET "family_id" = "id" WHERE "family_id" IS NULL;
ALTER TABLE "refresh_tokens" ALTER COLUMN "family_id" SET NOT NULL;

-- CreateIndex
CREATE INDEX "refresh_tokens_family_id_idx" ON "refresh_tokens"("family_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_expires_at_idx" ON "refresh_tokens"("expires_at");
