-- Create embeddings table (requires pgvector). Run while connected to database "rag".
-- If you get: type "vector" does not exist → install pgvector for your Postgres (see below).

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS embeddings (
  id         BIGSERIAL PRIMARY KEY,
  chunk_id   BIGINT NOT NULL UNIQUE REFERENCES chunks(id) ON DELETE CASCADE,
  embedding  vector(384) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
