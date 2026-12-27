-- Phase 5: background processing, extraction and chunking.

-- "Text extracted, not searchable yet". Placed after PROCESSING so the enum
-- reads in lifecycle order.
ALTER TYPE "document_status" ADD VALUE 'EXTRACTED' AFTER 'PROCESSING';

-- Where each chunk sits in its page's cleaned text. NOT NULL without a
-- default is safe: nothing wrote chunks before this phase, so the table is
-- empty on every existing installation.
ALTER TABLE "document_chunks" ADD COLUMN     "end_offset" INTEGER NOT NULL,
ADD COLUMN     "length" INTEGER NOT NULL,
ADD COLUMN     "overlap" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "start_offset" INTEGER NOT NULL;

ALTER TABLE "document_chunks"
  ADD CONSTRAINT "document_chunks_offsets_check"
    CHECK ("start_offset" >= 0 AND "end_offset" > "start_offset"),
  ADD CONSTRAINT "document_chunks_length_check" CHECK ("length" >= 0),
  ADD CONSTRAINT "document_chunks_overlap_check"
    CHECK ("overlap" >= 0 AND "overlap" <= "end_offset" - "start_offset");

-- Processing bookkeeping.
ALTER TABLE "documents" ADD COLUMN     "chunking_settings" JSONB,
ADD COLUMN     "processed_at" TIMESTAMPTZ(3),
ADD COLUMN     "processing_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "processing_started_at" TIMESTAMPTZ(3);

ALTER TABLE "documents"
  ADD CONSTRAINT "documents_processing_attempts_check" CHECK ("processing_attempts" >= 0);
