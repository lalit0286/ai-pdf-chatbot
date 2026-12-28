-- Phase 7: embedding the chunks and storing the vectors.
--
-- No vector columns: the vectors live behind the vector-store interface.
-- PostgreSQL records only which embedding space each document was indexed in,
-- so a model change shows up as "needs reindex" instead of silently searching
-- one model's vectors with another model's query.

-- "Embedding the chunks". After EXTRACTED so the enum reads in lifecycle
-- order: PENDING, PROCESSING, EXTRACTED, EMBEDDING, READY, FAILED.
ALTER TYPE "document_status" ADD VALUE 'EMBEDDING' AFTER 'EXTRACTED';

ALTER TABLE "documents" ADD COLUMN     "embedded_at" TIMESTAMPTZ(3),
ADD COLUMN     "embedding_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "embedding_space" TEXT,
ADD COLUMN     "embedding_started_at" TIMESTAMPTZ(3);

ALTER TABLE "documents"
  ADD CONSTRAINT "documents_embedding_attempts_check" CHECK ("embedding_attempts" >= 0);
