-- Use 384-dim vectors for local embedding model (e.g. all-MiniLM-L6-v2)
-- Run only if your embeddings table was created with vector(1536) and you need 384.
-- This clears existing embedding rows and changes the column type.
-- (Skip this file if you created the DB with 01-pgvector.sql that already uses vector(384).)
DELETE FROM embeddings;
ALTER TABLE embeddings DROP COLUMN IF EXISTS embedding;
ALTER TABLE embeddings ADD COLUMN embedding vector(384) NOT NULL;
